"""Read four fields of a Russian passport using local PaddleOCR models."""

from datetime import datetime
from io import BytesIO
from pathlib import Path
import os
import re
import subprocess
import sys
from zoneinfo import ZoneInfo

from PIL import Image, ImageOps

MODELS = Path(__file__).with_name("models")
MODEL_NAMES = {
    "doc_orientation_classify": "PP-LCNet_x1_0_doc_ori",
    "text_detection": "PP-OCRv5_mobile_det",
    "text_recognition": "eslav_PP-OCRv5_mobile_rec",
}
FIELDS = ("series", "number", "issued", "issuer")
OFFICE = re.compile(r"МВД|УФМС|МИГРАЦИОН|ОТДЕЛ|УПРАВЛЕН|ПОДРАЗДЕЛЕН|СЛУЖБ", re.I)
OFFICE_START = re.compile(r"^(?:ТП|МО|ГУ|ОМВД|УМВД)\b", re.I)
DATE = re.compile(r"(?<!\d)([0-9]{1,2})\s*[./-]\s*([0-9]{1,2})\s*[./-]\s*([0-9]{4})(?!\d)")
ISSUE_LABEL = re.compile(r"ДАТА\s*ВЫДАЧИ", re.I)
ISSUER_LABEL = re.compile(r"ПАСПОРТ\s+ВЫДАН|КЕМ\s+ВЫДАН", re.I)


def make_engine(download=False):
    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
    from paddleocr import PaddleOCR

    names = {f"{kind}_model_name": name for kind, name in MODEL_NAMES.items()}
    models = {f"{kind}_model_dir": str(MODELS / name) for kind, name in MODEL_NAMES.items()}
    if not download and any(not Path(path).is_dir() for path in models.values()):
        raise RuntimeError("Missing models")
    return PaddleOCR(
        **names, **({} if download else models), device="cpu", cpu_threads=2,
        enable_mkldnn=False, use_doc_orientation_classify=True,
        use_doc_unwarping=False, use_textline_orientation=False,
        text_det_limit_side_len=1400, text_det_limit_type="max", text_rec_score_thresh=0.55,
    )


def crop_phone_borders(image):
    if image.width / image.height > 0.6:
        return image
    center = image.convert("L").crop((image.width // 5, 0, image.width * 4 // 5, image.height))
    rows = center.resize((1, image.height), Image.Resampling.BOX).tobytes()
    groups = bytes(value >= 85 for value in rows)
    page = max(re.finditer(rb"\x01+", groups), key=lambda match: len(match[0]), default=None)
    if page and page.start() >= image.height * .07 and page.end() <= image.height * .95:
        if .57 <= image.width / len(page[0]) <= .95:
            return image.crop((0, page.start(), image.width, page.end()))
    return image


def load_image(data):
    if data.startswith(b"%PDF-"):
        data = subprocess.run(
            ["pdftoppm", "-f", "1", "-l", "1", "-scale-to", "1800", "-png", "-"],
            input=data, capture_output=True, timeout=8, check=True,
        ).stdout
    with Image.open(BytesIO(data)) as original:
        original.draft("RGB", (1800, 1800))
        image = ImageOps.exif_transpose(original).convert("RGB")
    image.thumbnail((1800, 1800))
    return crop_phone_borders(image)


def read_lines(result):
    lines = []
    for text, polygon in zip(result["rec_texts"], result["rec_polys"]):
        x, y = zip(*polygon)
        if text.strip():
            lines.append((min(x), (min(y) + max(y)) / 2, max(x), text.strip()))
    return sorted(lines, key=lambda line: (line[1], line[0]))


def extract_fields(lines, rotated, width, height):
    fields = dict.fromkeys(FIELDS, "")
    today = datetime.now(ZoneInfo("Europe/Moscow")).date()
    labels = [line for line in lines if ISSUE_LABEL.search(line[3])]
    issue_candidates = []
    for x, y, _, text in lines:
        if y >= height * .48 or re.search(r"РОЖДЕНИ", text, re.I):
            continue
        if not ISSUE_LABEL.search(text) and labels and not any(abs(y - label[1]) <= height * .035 for label in labels):
            continue
        for match in DATE.finditer(text):
            try:
                issued = datetime(int(match[3]), int(match[2]), int(match[1])).date()
            except ValueError:
                continue
            if 1997 <= issued.year and issued <= today:
                issue_candidates.append((issued, y))
    if len({issued for issued, _ in issue_candidates}) == 1:
        issued, issue_y = issue_candidates[0]
        fields["issued"] = issued.strftime("%d.%m.%Y")
    else:
        issue_y = min((line[1] for line in labels), default=height * .30)

    issuer_labels = [line for line in lines if ISSUER_LABEL.search(line[3])]
    after = min((line[1] for line in issuer_labels), default=height * .055) - height * .025
    office_lines = []
    for x, y, _, text in lines:
        if not (after <= y <= min(issue_y + height * .005, height * .37)) or x > width * .88:
            continue
        text = ISSUE_LABEL.split(text)[0]
        if DATE.search(text) or re.search(r"РОССИЙСКАЯ\s+ФЕДЕРАЦИЯ|КОД\s+ПОДРАЗДЕЛЕНИЯ", text, re.I):
            continue
        text = ISSUER_LABEL.sub("", text).strip(" .:-")
        if len(re.findall(r"[А-Яа-яЁё]", text)) >= 3:
            office_lines.append((y, x, text))
    office_lines.sort(key=lambda line: (round(line[0] / (height * .015)), line[1]))
    start = next((index for index, (_, _, text) in enumerate(office_lines)
                  if OFFICE.search(text) or OFFICE_START.search(text)), len(office_lines))
    office_lines = office_lines[start:]
    office = " ".join(line[2] for line in office_lines)
    if OFFICE.search(office) and 12 <= len(office) <= 350:
        fields["issuer"] = " ".join(office.split())

    numbers = []
    for strip in rotated:
        digit_lines = []
        for x, y, _, text in sorted(strip):
            compact = re.sub(r"[\s-]", "", text)
            if re.fullmatch(r"[0-9]{10}", compact):
                numbers.append(compact)
            elif re.fullmatch(r"[0-9]{2,6}", compact):
                digit_lines.append((x, y, compact))
        for index, (x, y, digits) in enumerate(digit_lines):
            if len(digits) not in (2, 4):
                continue
            pieces = [value for _, yy, value in digit_lines[index:] if abs(y - yy) < width * .025]
            for count in (2, 3):
                if len(pieces) >= count and len(pieces[count - 1]) == 6:
                    candidate = "".join(pieces[:count])
                    if len(candidate) == 10:
                        numbers.append(candidate)

    machine_numbers = set()
    for _, y, _, text in lines:
        if y < height * .55:
            continue
        mrz = re.match(r"([0-9]{9})([0-9])RUS", re.sub(r"\s", "", text).upper())
        if mrz:
            checksum = sum(int(digit) * weight for digit, weight in zip(mrz[1], (7, 3, 1) * 3)) % 10
            if checksum == int(mrz[2]):
                machine_numbers.add(mrz[1])
    verified = {
        number for number in numbers
        if (number[:3] + number[4:] in machine_numbers if machine_numbers else numbers.count(number) >= 2)
    }
    if len(verified) == 1:
        number = verified.pop()
        fields["series"], fields["number"] = number[:4], number[4:]
    return fields


def recognize(engine, image):
    import numpy as np

    result = next(iter(engine.predict(np.asarray(image)[:, :, ::-1].copy())))
    page = result["doc_preprocessor_res"]["output_img"]
    height, width = page.shape[:2]
    side = Image.fromarray(page[:, :, ::-1]).crop((int(width * .86), 0, width, height))
    rotated = []
    for angle in (90, 270):
        strip = np.asarray(side.rotate(angle, expand=True))[:, :, ::-1].copy()
        read = next(iter(engine.predict(strip, use_doc_orientation_classify=False)))
        rotated.append(read_lines(read))
    return extract_fields(read_lines(result), rotated, width, height)


if __name__ == "__main__":
    if sys.argv[1:] != ["--download"]:
        raise SystemExit("Use --download to prepare model files")
    engine = make_engine(download=True)
    import numpy as np
    # Exercise the actual inference backend before the running service is changed.
    next(iter(engine.predict(np.full((320, 240, 3), 255, dtype=np.uint8))))
