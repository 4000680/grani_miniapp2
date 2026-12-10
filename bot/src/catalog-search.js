import '../../shared/catalog-match.js';

const DEFAULT_CATALOG_URL = 'https://4000680.github.io/grani_miniapp2/tabs/utilsbor/spravochnik.json.gz.b64';
const { normalize, similarity, tokenSimilarity, tokens: searchTokens, transliterate } = globalThis.GraniCatalogMatch;
const BRAND_ALIASES = {
  'КИА':'KIA','БМВ':'BMW','МЕРСЕДЕС':'MERCEDES-BENZ','АУДИ':'AUDI','ТОЙОТА':'TOYOTA','ХОНДА':'HONDA','НИССАН':'NISSAN','МАЗДА':'MAZDA',
  'ХЕНДАЙ':'HYUNDAI','ХЮНДАЙ':'HYUNDAI','ФОЛЬКСВАГЕН':'VOLKSWAGEN','ШКОДА':'SKODA','РЕНО':'RENAULT','ФОРД':'FORD','ЛЕКСУС':'LEXUS',
  'ВОЛЬВО':'VOLVO','ПОРШЕ':'PORSCHE','ДЖИЛИ':'GEELY','ЧЕРИ':'CHERY','ХАВАЛ':'HAVAL','ХАВЕЙЛ':'HAVAL','БАЙДИ':'BYD','ЗИКР':'ZEEKR',
  'ГАК':'GAC','GAK':'GAC','ТРАМЧИ':'TRUMPCHI','ТРАНЧИ':'TRUMPCHI'
};
const RELATED_BRANDS = { GAC: new Set(['GAC','TRUMPCHI']), TRUMPCHI: new Set(['GAC','TRUMPCHI']) };
let catalogPromise = null;
let catalogLoadedAt = 0;
const catalogIndexes = new WeakMap();

function modelTokens(value) {
  // Split letter-to-number boundaries, but keep leading-number suffixes
  // together (30d, 4matic). The same rule is used for input and template data.
  return searchTokens(value).flatMap(token => token.replace(/([a-z])([0-9])/g, '$1 $2').split(' '));
}
function compactBrand(parts) {
  return parts.filter((token,index) => token !== 'and' || index === 0 || index === parts.length-1).join('');
}

export function normalizeCatalogText(value) { return normalize(value).toUpperCase(); }

export function parseCatalogQuery(text) {
  const source = String(text || '').trim();
  const years = [...source.matchAll(/\b((?:19|20)\d{2})\b/g)];
  if (years.length > 1) return null;
  const year = years.length ? Number(years[0][1]) : null;
  const withoutYear = years.length ? source.replace(years[0][0], ' ') : source;
  const words = normalizeCatalogText(withoutYear).split(' ').filter(word => word && !['ГОД','ГОДА','Г','YEAR'].includes(word));
  if (!words.length) return null;
  if (BRAND_ALIASES[words[0]]) words[0] = BRAND_ALIASES[words[0]];
  return { year, vehicleText: words.join(' '), tokens: words };
}

function base64Bytes(value) {
  const binary = atob(value), bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
async function inflateJson(base64) {
  const stream = new Blob([base64Bytes(base64.trim())]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Response(stream).json();
}
export async function loadCatalog(url = DEFAULT_CATALOG_URL) {
  if (catalogPromise && Date.now() - catalogLoadedAt < 60 * 60 * 1000) return catalogPromise;
  catalogLoadedAt = Date.now();
  catalogPromise = fetch(url, { headers:{accept:'text/plain'}, cf:{cacheTtl:3600,cacheEverything:true} }).then(async response => {
    if (!response.ok) throw new Error(`шаблон СЭП недоступен (HTTP ${response.status})`);
    const parsed = await inflateJson(await response.text());
    if (!Array.isArray(parsed?.brands) || !Array.isArray(parsed?.models) || !Array.isArray(parsed?.rows)) throw new Error('неверный формат шаблона СЭП');
    return parsed;
  }).catch(error => { catalogPromise = null; catalogLoadedAt = 0; throw error; });
  return catalogPromise;
}

function candidateFromRow(catalog, row, rowIndex) {
  return { rowIndex, brandIndex:row[0], modelIndex:row[1], brand:catalog.brands[row[0]]||'', model:catalog.models[row[1]]||'', year:Number(row[2]),
    eco:row[3]>=0?catalog.eco?.[row[3]]||'':'', combustionKw:Number(row[4])||0, electricKw:Number(row[5])||0,
    mass:Number(row[6])||null, massFrom:Number(row[7])||null, massTo:Number(row[8])||null };
}
export function getCatalogCandidate(catalog, rowIndex) {
  const row = catalog.rows[Number(rowIndex)];
  return row ? candidateFromRow(catalog, row, Number(rowIndex)) : null;
}

function catalogIndex(catalog) {
  if (catalogIndexes.has(catalog)) return catalogIndexes.get(catalog);
  const result={
    brands:catalog.brands.map((brand,brandIndex)=>({
      brandIndex,brand:brand||'',brandTokens:searchTokens(brand),brandCanonical:transliterate(brand).replace(/\s/g,'')
    })),
    rowsByBrand:new Map(), entriesByBrand:new Map(), modelVocabularyByBrand:new Map()
  };
  // Imported rows need not be sorted by brand. Keep their original positions:
  // Telegram callbacks use rowIndex to retrieve the selected power and mass.
  for(let rowIndex=0;rowIndex<catalog.rows.length;rowIndex++){
    const brandIndex=Number(catalog.rows[rowIndex][0]);
    if(!result.rowsByBrand.has(brandIndex))result.rowsByBrand.set(brandIndex,[]);
    result.rowsByBrand.get(brandIndex).push(rowIndex);
  }
  catalogIndexes.set(catalog,result);
  return result;
}

function catalogEntriesForBrand(catalog,index,brandIndex) {
  if(index.entriesByBrand.has(brandIndex))return index.entriesByBrand.get(brandIndex);
  const entries=new Map();
  const brand=catalog.brands[brandIndex]||'',brandTokens=searchTokens(brand),brandCanonical=transliterate(brand).replace(/\s/g,'');
  for(const rowIndex of index.rowsByBrand.get(brandIndex)||[]){
    const row=catalog.rows[rowIndex],key=`${row[1]}:${row[2]}`;
    let entry=entries.get(key);
    if(!entry){const model=catalog.models[row[1]]||'';entry={key,brandIndex,modelIndex:row[1],brand,model,year:Number(row[2]),rowIndexes:[],brandTokens,modelTokens:modelTokens(model),brandCanonical};entries.set(key,entry);}
    entry.rowIndexes.push(rowIndex);
  }
  const result=[...entries.values()];
  index.modelVocabularyByBrand.set(brandIndex,new Set(result.flatMap(entry=>entry.modelTokens)));
  index.entriesByBrand.set(brandIndex,result);return result;
}

function brandMatch(queryTokens, entry) {
  let best={score:0,start:0,count:1,queryBrand:queryTokens[0]||'',related:false};
  const expected=compactBrand(entry.brandTokens);
  const maximum=Math.min(entry.brandTokens.length+2,queryTokens.length);
  for (let start=0; start<queryTokens.length; start++) {
   for(let count=1;count<=maximum && start+count<=queryTokens.length;count++) {
    const span=queryTokens.slice(start,start+count);
    // A model number must not be swallowed by a multiword brand typo match.
    if (!/\d/.test(expected) && span.some(token=>/\d/.test(token))) continue;
    const part=span.join(' '), canonical=compactBrand(span);
    const related=RELATED_BRANDS[normalizeCatalogText(part)]?.has(normalizeCatalogText(entry.brand))||false;
    const score=related?1:similarity(canonical,expected);
    if (score>best.score) best={score,start,count,queryBrand:part,related,confidence:score};
   }
  }
  return best;
}

function scoreEntry(parsedQuery, entry, knownBrandMatch=null, vocabulary=null) {
  const queryTokens=searchTokens(parsedQuery.vehicleText), brand=knownBrandMatch||brandMatch(queryTokens,entry);
  const modelQuery=queryTokens.filter((_,index)=>index<brand.start||index>=brand.start+brand.count).flatMap(modelTokens);
  if (!modelQuery.length) return {score:brand.score*0.78,brandScore:brand.score,modelScore:0,exact:false,broad:true,strongMatches:0,relatedBrand:brand.related};
  if (modelQuery.length === 1 && /^\d$/.test(modelQuery[0])) {
    const digit = modelQuery[0];
    const leadingToken = entry.modelTokens[0] || '';
    const fullModel = entry.modelTokens.length === 1 && leadingToken === digit;
    const matchesSeries = leadingToken === digit ||
      (leadingToken.startsWith(digit) && /^\d{3}[a-z]*$/.test(leadingToken));
    const modelScore = fullModel ? 1 : matchesSeries ? 0.8 : 0;
    return {
      score: brand.score * 0.4 + modelScore * 0.6,
      brandScore: brand.score, modelScore, fullModel,
      exact: matchesSeries && brand.score >= 0.86,
      broad: false, strongMatches: Number(matchesSeries),
      numericConflict: !matchesSeries, relatedBrand: brand.related
    };
  }
  const queryScores=modelQuery.map(token=>Math.max(0,...entry.modelTokens.map(candidate=>tokenSimilarity(token,candidate))));
  const candidateScores=entry.modelTokens.map(token=>Math.max(0,...modelQuery.map(candidate=>tokenSimilarity(token,candidate))));
  const queryCoverage=queryScores.reduce((s,v)=>s+v,0)/queryScores.length;
  const candidateCoverage=candidateScores.reduce((s,v)=>s+v,0)/Math.max(1,candidateScores.length);
  const strongest=Math.max(0,...queryScores), strongMatches=queryScores.filter(value=>value>=0.78).length;
  const firstNumberIndex=modelQuery.findIndex(token=>/^\d+$/.test(token));
  const firstNumber=modelQuery[firstNumberIndex];
  const candidateNumbers=entry.modelTokens.flatMap(token=>token.match(/^(\d+)(?:[a-z]+)?$/)?.[1] || []);
  const numericConflict=Boolean(firstNumber &&
    (firstNumberIndex===0 || firstNumber.length>=2 || candidateNumbers.length) &&
    !candidateNumbers.includes(firstNumber));
  const claimedFamily=modelQuery.filter(token=>/^[a-z]{2,}$/.test(token) && vocabulary?.has(token));
  const familyConflict=claimedFamily.some(token=>!entry.modelTokens.includes(token));
  const fullModel=modelQuery.join('')===entry.modelTokens.join('') ||
    [...modelQuery].sort().join(' ')===[...entry.modelTokens].sort().join(' ');
  let modelScore=Math.max(queryCoverage*0.55+candidateCoverage*0.45,strongest*0.8);
  modelScore-=Math.min(0.12,Math.max(0,modelQuery.length-strongMatches)*0.025);
  const directedTokenMatch = queryToken => entry.modelTokens.some(candidateToken => {
    if (queryToken === candidateToken) return true;
    return queryToken.length >= 2 && candidateToken.length >= queryToken.length && candidateToken.includes(queryToken);
  });
  if(fullModel)modelScore=1;
  const exact=brand.score>=0.86 && (fullModel || modelQuery.every(directedTokenMatch));
  return {score:brand.score*0.4+Math.max(0,modelScore)*0.6,brandScore:brand.score,modelScore:Math.max(0,modelScore),exact,broad:false,strongMatches,fullModel,numericConflict,familyConflict,relatedBrand:brand.related};
}

function exactBrandMatch(queryTokens,entry) {
  // Conjunctions and spacing belong to the brand, not to the model. Match
  // variable-length spans so a missing AND cannot consume the model number.
  const expected=compactBrand(entry.brandTokens);
  const maximum=Math.min(queryTokens.length,entry.brandTokens.length+2);
  for(let start=0;start<queryTokens.length;start++){
    for(let count=1;count<=maximum && start+count<=queryTokens.length;count++){
      const span=queryTokens.slice(start,start+count);
      if(compactBrand(span)===expected)return {score:1,start,count,queryBrand:span.join(' '),related:false};
    }
  }
  return null;
}

function appendRelatedBrands(selected,index,queryTokens) {
  const selectedIndexes=new Set(selected.map(item=>item.entry.brandIndex));
  for(const item of [...selected]){
    const related=RELATED_BRANDS[normalizeCatalogText(item.queryBrand)];
    if(!related)continue;
    for(const candidate of index.brands){
      if(!related.has(normalizeCatalogText(candidate.brand))||selectedIndexes.has(candidate.brandIndex))continue;
      selected.push({...brandMatch(queryTokens,candidate),entry:candidate,score:1,related:true});
      selectedIndexes.add(candidate.brandIndex);
    }
  }
  return selected;
}

function candidateBrands(catalog,parsedQuery) {
  const index=catalogIndex(catalog),queryTokens=searchTokens(parsedQuery.vehicleText);
  const exact=index.brands.flatMap(entry=>{const match=exactBrandMatch(queryTokens,entry);return match?[{...match,entry}]:[];});
  if(exact.length)return {index,selected:appendRelatedBrands(exact,index,queryTokens),status:'exact'};
  const ranked=index.brands.map(entry=>({...brandMatch(queryTokens,entry),entry})).sort((a,b)=>b.score-a.score);
  const topScore=ranked[0]?.score||0;
  // Resolve a clear brand typo before comparing models. A model from another
  // brand must not override a confidently recognized brand. Ambiguous brand
  // spellings still produce suggestions rather than an automatic choice.
  const typoConfidence=ranked[0]?.confidence||0;
  if(typoConfidence>=0.78 && topScore-(ranked[1]?.score||0)>=0.12) {
    return {index,selected:appendRelatedBrands([ranked[0]],index,queryTokens),status:'confident'};
  }
  const minimum=topScore===1?0.8:Math.max(0.3,topScore-0.5);
  const selected=ranked.filter(item=>item.score>=minimum).slice(0,24);
  return {index,selected:appendRelatedBrands(selected,index,queryTokens),status:topScore>=0.45?'ambiguous':'none'};
}

export function resolveCatalogBrand(catalog, parsedQuery) {
  const {selected,status}=candidateBrands(catalog,parsedQuery);
  const top=selected[0]?.score||0;
  const candidates=selected.filter(item=>item.score>=Math.max(0.45,top-0.15)).slice(0,5).map(item=>({
    brandIndex:item.entry.brandIndex,brand:item.entry.brand,
    remainingTokens:searchTokens(parsedQuery.vehicleText).filter((_,index)=>index<item.start||index>=item.start+item.count)
  }));
  return {status,candidates};
}

export function selectCatalogBrandQuery(catalog, parsedQuery, brandIndex) {
  const candidate=resolveCatalogBrand(catalog,parsedQuery).candidates.find(item=>item.brandIndex===Number(brandIndex));
  if(!candidate)return null;
  const tokens = searchTokens(parsedQuery.vehicleText);
  const brandPrefix = searchTokens(candidate.brand).join('');
  const suffixes = new Set(tokens.slice(1).map((_, index) => tokens.slice(index + 1).join('')));
  const index = catalogIndex(catalog);
  const embeddedModel = catalogEntriesForBrand(catalog, index, candidate.brandIndex).find(entry => {
    const name = entry.modelTokens.join('');
    return (!parsedQuery.year || entry.year === parsedQuery.year) &&
      name.length > brandPrefix.length && name.startsWith(brandPrefix) && suffixes.has(name);
  });
  const model = embeddedModel ? [embeddedModel.model] : candidate.remainingTokens;
  return {...parsedQuery,...parseCatalogQuery([candidate.brand,...model,parsedQuery.year||''].join(' '))};
}

function rankedEntries(catalog, parsedQuery, mode) {
  if (!parsedQuery) return [];
  const matches=[];
  const {index,selected}=candidateBrands(catalog,parsedQuery);
  for(const selectedBrand of selected){
    for (const entry of catalogEntriesForBrand(catalog,index,selectedBrand.entry.brandIndex)) {
      if (parsedQuery.year && entry.year!==parsedQuery.year) continue;
      const rank=scoreEntry(parsedQuery,entry,selectedBrand,index.modelVocabularyByBrand.get(entry.brandIndex));
      if(rank.numericConflict || rank.familyConflict)continue;
      if (mode==='exact') { if (!rank.exact) continue; }
      else {
        if (rank.brandScore<0.35 && !rank.strongMatches) continue;
        // An exact brand is not evidence that an unrelated model fits.
        if (!rank.broad && !rank.strongMatches && rank.modelScore<0.48) continue;
        if (rank.score<0.52) continue;
      }
      matches.push({...entry,...rank,rowsCount:entry.rowIndexes.length});
    }
  }
  return matches.sort((a,b)=>b.score-a.score||b.year-a.year||a.model.localeCompare(b.model,'ru'));
}

export function listCatalogSuggestions(catalog, parsedQuery, limit=26) {
  const ranked = rankedEntries(catalog,parsedQuery,'fuzzy');
  const top = ranked[0];
  const safeRanked = ranked.filter(item =>
    (!top || top.brandScore<0.95 || item.brandIndex===top.brandIndex || item.relatedBrand) &&
    (item.broad || !top || item.score>=top.score-0.18)
  );
  return safeRanked.slice(0,Math.max(1,Number(limit)||26))
    .map(item=>({...item,relatedBrand:Boolean(item.relatedBrand&&normalizeCatalogText(item.brand)!==normalizeCatalogText(parsedQuery.tokens?.[0]))}));
}
export function listCatalogModifications(catalog, parsedQuery) {
  const ranked=rankedEntries(catalog,parsedQuery,'exact');
  const full=ranked.filter(item=>item.fullModel);
  return full.length?full:ranked;
}

export function listCatalogBrandModels(catalog, parsedQuery) {
  if (!parsedQuery) return [];
  const {index,selected,status}=candidateBrands(catalog,parsedQuery);
  if (!['exact','confident'].includes(status)) return [];
  return selected.flatMap(brand=>catalogEntriesForBrand(catalog,index,brand.entry.brandIndex))
    .filter(entry=>!parsedQuery.year || entry.year===parsedQuery.year)
    .sort((a,b)=>a.model.localeCompare(b.model,'ru') || b.year-a.year);
}

export function listCatalogBaseModels(catalog, parsedQuery) {
  if (!parsedQuery || listCatalogModifications(catalog,parsedQuery).length) return [];
  const resolution=resolveCatalogBrand(catalog,parsedQuery);
  return listCatalogBrandModels(catalog,parsedQuery).filter(entry=>{
    const brand=resolution.candidates.find(item=>item.brandIndex===entry.brandIndex);
    const query=brand?.remainingTokens.flatMap(modelTokens) || [];
    return entry.modelTokens.length>0 && entry.modelTokens.length<query.length &&
      entry.modelTokens.every((token,index)=>token===query[index]) &&
      !query.slice(entry.modelTokens.length).some(token=>/\d/.test(token));
  });
}

export function listCatalogNeighborYears(catalog, parsedQuery) {
  if (!parsedQuery?.year || listCatalogModifications(catalog, parsedQuery).length) return [];
  return rankedEntries(catalog, {...parsedQuery, year:null}, 'exact')
    .filter(item => item.modelScore === 1 && Math.abs(item.year-parsedQuery.year) === 1)
    .sort((a,b) => b.year-a.year || a.model.localeCompare(b.model,'ru'));
}

export function applyCatalogTemplateChoice(candidate, choice) {
  if (!candidate || !choice || candidate.brandIndex !== choice.brandIndex ||
      candidate.modelIndex !== choice.modelIndex || candidate.year !== choice.templateYear) return candidate;
  return {...candidate, templateYear:candidate.year, year:choice.vehicleYear};
}

export function paginateCatalogModifications(modifications,page=0,pageSize=8) {
  const size=Math.max(1,Math.floor(Number(pageSize))||8), pageCount=Math.max(1,Math.ceil(modifications.length/size));
  const currentPage=Math.min(Math.max(0,Math.floor(Number(page))||0),pageCount-1), startIndex=currentPage*size;
  return {items:modifications.slice(startIndex,startIndex+size),currentPage,pageCount,total:modifications.length,startIndex};
}
export function getCatalogVariants(catalog,brandIndex,modelIndex,year) {
  const variants=[],seen=new Set();
  for(let rowIndex=0;rowIndex<catalog.rows.length;rowIndex++){
    const row=catalog.rows[rowIndex];
    if(row[0]!==Number(brandIndex)||row[1]!==Number(modelIndex)||Number(row[2])!==Number(year))continue;
    const key=[Number(row[4])||0,Number(row[5])||0,Number(row[6])||0,Number(row[7])||0,Number(row[8])||0].join(':');
    if(seen.has(key))continue; seen.add(key); variants.push(candidateFromRow(catalog,row,rowIndex));
  }
  return variants.sort((a,b)=>(a.mass||a.massFrom||Infinity)-(b.mass||b.massFrom||Infinity)||(a.combustionKw+a.electricKw)-(b.combustionKw+b.electricKw));
}
export function paginateCatalogVariants(variants,page=0,pageSize=8) {
  const selectable=variants.filter(candidate=>candidate.mass),size=Math.max(1,Math.floor(Number(pageSize))||8),pageCount=Math.max(1,Math.ceil(selectable.length/size));
  const currentPage=Math.min(Math.max(0,Math.floor(Number(page))||0),pageCount-1);
  return {items:selectable.slice(currentPage*size,(currentPage+1)*size),currentPage,pageCount,total:selectable.length};
}
export function searchCatalog(catalog,parsedQuery,weight=null,limit=8) {
  let entries=listCatalogModifications(catalog,parsedQuery); if(!entries.length)entries=rankedEntries(catalog,parsedQuery,'fuzzy');
  const rows=entries.flatMap(entry=>entry.rowIndexes.map(rowIndex=>({entry,rowIndex,row:catalog.rows[rowIndex]})));
  let selected=rows;
  if(weight!==null&&weight!==undefined){const value=Number(weight),exact=rows.filter(item=>Number(item.row[6])&&Math.abs(Number(item.row[6])-value)<1),ranged=rows.filter(item=>Number(item.row[7])&&Number(item.row[8])&&value>=Number(item.row[7])&&value<=Number(item.row[8]));selected=exact.length?exact:ranged;}
  const seen=new Set();
  return selected.filter(item=>{const key=[item.row[0],item.row[1],item.row[2],Number(item.row[4])||0,Number(item.row[5])||0].join(':');if(seen.has(key))return false;seen.add(key);return true;})
    .map(item=>({...candidateFromRow(catalog,item.row,item.rowIndex),score:item.entry.score})).sort((a,b)=>b.score-a.score||a.model.localeCompare(b.model,'ru')).slice(0,limit);
}
export function parseCatalogWeight(value){const match=String(value||'').replace(/\s+/g,'').match(/\d{3,5}/);if(!match)return null;const weight=Number(match[0]);return weight>=500&&weight<=10000?weight:null;}
export function calculationPower(candidate,electric){if(electric){if(!candidate.electricKw)throw new Error('В шаблоне СЭП не указана 30-минутная мощность для электрорасчёта');return Math.round(candidate.electricKw*100)/100;}const total=candidate.combustionKw+candidate.electricKw;if(!total)throw new Error('В шаблоне СЭП не указана мощность автомобиля');return Math.round(total*100)/100;}
