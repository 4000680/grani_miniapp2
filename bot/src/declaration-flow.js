import { calculateUtil } from './document-processing.js';
import { selectUtilRate } from '../../shared/util-rate-selector.js';
import { DECLARATION_PRICE_LIST } from './declaration-price-list.js';
import { electricExciseRate } from './customs-calculation.js';

export const DECLARATION_COUNTRIES = {
  KG: { label: 'Киргизия', currency: 'KGS' },
  AM: { label: 'Армения', currency: 'AMD' },
  BY: { label: 'Беларусь', currency: 'BYN' },
  KZ: { label: 'Казахстан', currency: 'KZT' }
};

function normalized(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/Ё/g, 'Е')
    .replace(/[^A-ZА-Я0-9+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function score(query, candidate) {
  const queryWords = new Set(normalized(query).split(' ').filter(Boolean));
  const candidateWords = new Set(normalized(candidate).split(' ').filter(Boolean));
  let common = 0;
  for (const word of queryWords) if (candidateWords.has(word)) common++;
  return common * 100 - Math.abs(queryWords.size - candidateWords.size) * 5 - Math.abs(String(query).length - String(candidate).length) / 100;
}

export function findDeclarationPrice(name, priceList = DECLARATION_PRICE_LIST) {
  const query = normalized(name);
  if (!query) return { exact: null, closest: [] };
  // Spaces may vary inside a model (RAV4 / RAV 4), but every other character
  // and all trim words must still match. Never turn a base model into PLUS/HYBRID.
  const compactQuery = query.replace(/ /g, '');
  const literalMatches = priceList.filter(item => normalized(item.name) === query);
  const matches = literalMatches.length ? literalMatches
    : priceList.filter(item => normalized(item.name).replace(/ /g, '') === compactQuery);
  const exact = matches.length === 1 ? matches[0] : null;
  if (matches.length > 1) return { exact: null, closest: matches };
  // A base name with several coded modifications is not an exact match.
  // Preserve every such modification for explicit paginated selection.
  if (!exact) {
    const family = priceList.filter(item => {
      const words = normalized(item.name).split(' ');
      return words.some((_, index) => index < words.length - 1 && words.slice(0, index + 1).join('') === compactQuery);
    });
    if (family.length) return { exact: null, closest: family };
  }
  const closest = priceList
    .map(item => ({ ...item, score: score(name, item.name) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 5)
    .map(({ score: _score, ...item }) => item);
  return { exact, closest };
}

export function commercialDeclarationUtil(vehicle, calculationYear = new Date().getUTCFullYear()) {
  const utilVehicle = String(vehicle?.category || '').toUpperCase() === 'M1G'
    ? { ...vehicle, category: 'M1' }
    : vehicle;
  const calculationCcm = ['series', 'ev'].includes(utilVehicle?.hybridType) ? null : utilVehicle?.ccm;
  const powertrain = calculationCcm ? 'combustion' : 'electric';
  return calculateUtil(utilVehicle, new Date(), calculationYear).map(item => {
    const rate = String(utilVehicle?.category || '').toUpperCase() === 'M1'
      ? selectUtilRate({
          category: 'M1', powertrain, payer: 'commercial', ccm: calculationCcm,
          powerKw: utilVehicle?.totalKw, age: item.age, year: calculationYear
        })
      : null;
    return {
      age: item.age,
      amount: item.commercial,
      coefficient: item.utilCoefficient ?? item.utilRate?.coefficient ?? rate?.coefficient ?? null,
      calculationYear: item.utilRate?.calculationYear ?? rate?.calculationYear ?? calculationYear
    };
  });
}

function declarationExciseApplies(category) {
  const normalizedCategory = String(category || '').trim().toUpperCase();
  return normalizedCategory === 'M1' || normalizedCategory === 'M1G';
}

// ЕТТ ЕАЭС, Решение Совета ЕЭК № 80 от 14.09.2021, группа 87,
// редакция от 21.09.2026. Только подтверждённые адвалорные ставки.
export function resolveDeclarationDuty({ tnVedCode, dutyPercent, dutyAmountRub } = {}) {
  const code = String(tnVedCode || '').replace(/\s/g, '');
  if (code && !/^\d{10}$/.test(code)) throw new Error('Код ТН ВЭД должен содержать 10 цифр');
  if (dutyAmountRub != null) {
    if (!Number.isFinite(dutyAmountRub) || dutyAmountRub < 0) throw new Error('Некорректная сумма пошлины');
    return { code, percent: null, amountRub: dutyAmountRub, confirmed: true, source: 'сумма указана пользователем' };
  }
  if (dutyPercent != null) {
    if (!Number.isFinite(dutyPercent) || dutyPercent < 0 || dutyPercent > 100) throw new Error('Некорректная ставка пошлины');
    return { code, percent: dutyPercent, confirmed: true, source: 'ставка указана пользователем' };
  }
  if (!code) return { code, percent: 15, confirmed: false, source: 'предварительная ставка, требуется сверка ТН ВЭД' };
  let percent;
  if (/^87012[1239]1011$/.test(code)) percent = 5;
  else if (/^87012[1239]1019$/.test(code) || /^8701241010$/.test(code) || /^87012[12349]901[29]$/.test(code)) percent = 10;
  else if (/^87012[12349](1090|9090)$/.test(code)) percent = 13;
  if (percent == null) throw new Error('Для этого кода ставка не определена автоматически. Укажите проверенную процентную ставку или сумму пошлины в рублях.');
  return { code, percent, confirmed: true, source: 'ЕТТ ЕАЭС, решение № 80, группа 87' };
}

export function parseDeclarationDutyInput(value) {
  const input = String(value ?? '').trim();
  const code = input.replace(/\s/g, '');
  if (/^\d{10}$/.test(code)) return { tnVedCode: code };
  const amount = input.match(/^сумма\s+([\d\s]+(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)?$/i);
  if (amount) {
    const rub = Number(amount[1].replace(/\s/g,'').replace(',','.'));
    return Number.isFinite(rub) && rub >= 0 ? { dutyAmountRub: rub } : null;
  }
  if (!/^\d{1,3}(?:[.,]\d{1,4})?\s*%?$/.test(input)) return null;
  const rate = Number(input.replace(/%/g, '').replace(',', '.').trim());
  return rate <= 100 ? { dutyPercent: rate } : null;
}

export function declarationPriceRow(name, price) {
  const matches = [];
  DECLARATION_PRICE_LIST.forEach((row, index) => {
    if (row.name === name && row.price === price) matches.push(index + 1);
  });
  return matches.length === 1 ? matches[0] : null;
}

export function calculateDeclarationPayment({ priceRub, priceName, vehicle, paidDutyRub = 0, paidVatRub = 0, tnVedCode, dutyPercent, dutyAmountRub, calculationYear = new Date().getUTCFullYear() }) {
  const price = Number(priceRub);
  const powerKw = Number(vehicle?.totalKw);
  if (!Number.isFinite(price) || price <= 0) throw new Error('Не указана стоимость автомобиля');
  if (!Number.isFinite(powerKw) || powerKw <= 0) throw new Error('Не указана мощность автомобиля');
  const dutyRate = resolveDeclarationDuty({ tnVedCode, dutyPercent, dutyAmountRub });
  const duty = Math.round(dutyRate.amountRub ?? price * dutyRate.percent / 100);
  const hp = powerKw / 0.75;
  const excise = declarationExciseApplies(vehicle?.category)
    ? Math.round(hp * electricExciseRate(powerKw))
    : 0;
  const vat = Math.round((price + duty + excise) * 0.22);
  // Each foreign payment offsets only its own charge, never other payments.
  const dutyDifference = Math.max(0, duty - paidDutyRub);
  const vatDifference = Math.max(0, vat - paidVatRub);
  const util = commercialDeclarationUtil(vehicle, calculationYear).map(item => ({
    ...item,
    dutyDifference: Math.round(dutyDifference),
    vatDifference: Math.round(vatDifference),
    total: Math.round(dutyDifference + vatDifference + excise + item.amount)
  }));
  return { price, priceRow: declarationPriceRow(priceName, price), duty, dutyRate, excise, vat, util, calculationYear };
}

// PP RF 1291, section II, points 12 and 17(1), note 9; as amended by 1065/1713.
export function internationalTractorBasis(vehicle) {
  const mass = Number(vehicle?.maxMass);
  if (vehicle?.category !== 'N3' || !Number.isFinite(mass) || mass <= 12000 ||
      !['tractor', 'tractor-international'].includes(vehicle.cargoType)) return null;
  const point = mass > 20000 ? '17(1)' : '12';
  return `ПП РФ от 26.12.2013 № 1291, раздел II, п. ${point}, сноска 9. ` +
    'Специальный коэффициент применим только к тягачам Евро-5/6 для международных перевозок в пределах количества ТС, подтверждённого Минтрансом по согласованию с Минпромторгом. Без подтверждения применяется обычная ставка.';
}

export function internationalDeclarationPayment(state) {
  if (!internationalTractorBasis(state?.vehicle) || !resolveDeclarationDuty(state).confirmed) return null;
  return calculateDeclarationPayment({ ...state, vehicle: { ...state.vehicle, cargoType: 'tractor-international' } });
}

// The special recycling coefficient and the customs tariff have independent
// eligibility conditions. For older results without a verified tariff, show
// hypothetical 5% / 10% variants, never the generic 15% as a confirmed rate.
export function internationalDeclarationAlternatives(state) {
  if (!internationalTractorBasis(state?.vehicle)) return [];
  const verified = internationalDeclarationPayment(state);
  if (verified) return [{ payment: verified, condition: null }];
  const age = Number(state.calculationYear ?? new Date().getUTCFullYear()) - Number(state.vehicle.year);
  if (!Number.isFinite(age) || age < 0 || age >= 7) return [];
  return [
    { percent: 5, condition: 'Новый тягач Евро-4 и выше; код 8701211011 для дизельного тягача' },
    { percent: 10, condition: 'Прочий новый тягач или бывший в эксплуатации до 7 лет (проверьте код ТН ВЭД)' }
  ].map(({ percent, condition }) => {
    const payment = internationalDeclarationPayment({ ...state, dutyPercent: percent });
    payment.dutyRate = { ...payment.dutyRate, confirmed: false, source: 'условный вариант ЕТТ ЕАЭС, решение № 80, группа 87' };
    return { payment, condition };
  });
}
