import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const CIGARETTE_COMMANDS = new Set(["s", "S", "sigara"]);
const REPORT_COMMAND = "rapor";
const DETAILED_REPORT_COMMANDS = new Set(["drapor", "detayli rapor"]);
const CLOSE_DAY_COMMAND = "SHAPER_GUNU_BITIR";
const CLOSE_DAY_NORMALIZED_COMMANDS = new Set([
  "shaper_gunu_bitir",
  "shaper gunu bitir",
  "gunu bitir",
]);
const MEAL_PARSE_PROVIDER = "google";
const MEAL_PARSE_MODEL = "gemini-2.5-flash-lite";
const NUTRITION_REFERENCE_RELATIVE_PATH = path.join("nutrition", "food_reference.json");
const WEIGHT_INVALID_TEXT = "Kilo degerini anlayamadim. Ornek: kilo 75.4";
const TRACKING_DAY_BOUNDARY_HOUR = 4;
const MEAL_TYPES = new Set([
  "kahvalti",
  "ogle",
  "aksam",
  "gece",
  "ara_ogun",
  "unknown",
]);
const WRITE_ERROR_TEXT = "Kayit yapilamadi. Tekrar deneme; once kontrol et.";
const UNCLEAR_MEAL_TEXT = "Yemegi net anlayamadim. Tekrar daha acik yaz.";
const PROFILE_DEFAULTS = {
  version: "0.5",
  user: { name: "Demo" },
  targets: {
    dailyCalories: 2100,
    dailyCigaretteLimit: 10,
    finalCigaretteGoal: 0,
  },
  body: {
    currentWeightKg: 75,
    targetWeightKg: 72,
  },
};
const MEAL_ACTION_PATTERNS = [
  /\byedim\b/,
  /\bictim\b/,
  /\byiyorum\b/,
  /\biciyorum\b/,
];
const MEAL_CONTEXT_PATTERNS = [
  /\bkahvalti\b/,
  /\bogle\b/,
  /\baksam\b/,
  /\bgece ogunu\b/,
  /\bogun\b/,
  /\byemek\b/,
];
const MEAL_PREFIXES = ["yemek:", "ogun:", "yedim:", "kalori:"];
const WEIGHT_MIN_KG = 35;
const WEIGHT_MAX_KG = 200;
let nutritionReferenceCache = {
  filePath: "",
  data: null,
};

function resolvePluginConfig(api) {
  const config = api?.pluginConfig;

  if (!config || typeof config !== "object") {
    return null;
  }

  const workspaceDir = asNonEmptyString(config.workspaceDir);
  const agentId = asNonEmptyString(config.agentId);
  const telegramAccountId = asNonEmptyString(config.telegramAccountId);
  const timezone = asNonEmptyString(config.timezone);

  if (!workspaceDir || !agentId || !telegramAccountId || !timezone) {
    return null;
  }

  return {
    workspaceDir,
    agentId,
    telegramAccountId,
    timezone,
  };
}

function asNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function asText(value) {
  if (typeof value === "string") {
    return value;
  }

  if (value === null || value === undefined) {
    return "";
  }

  return String(value);
}

function safeNumber(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function roundToOneDecimal(value) {
  return Math.round(Number(value) * 10) / 10;
}

function normalizeTurkishAscii(value) {
  return asText(value)
    .normalize("NFD")
    .toLocaleLowerCase("tr-TR")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u00E7]/g, "c")
    .replace(/[\u011F]/g, "g")
    .replace(/[\u0131]/g, "i")
    .replace(/[\u0130]/g, "i")
    .replace(/[\u00F6]/g, "o")
    .replace(/[\u015F]/g, "s")
    .replace(/[\u00FC]/g, "u");
}

function normalizeMealType(value) {
  const normalized = normalizeTurkishAscii(value).replace(/\s+/g, " ").trim();

  if (!normalized) {
    return "unknown";
  }

  if (normalized.includes("kahvalti")) {
    return "kahvalti";
  }

  if (normalized.includes("ogle")) {
    return "ogle";
  }

  if (normalized.includes("aksam")) {
    return "aksam";
  }

  if (normalized.includes("ara") || normalized.includes("snack")) {
    return "ara_ogun";
  }

  if (normalized.includes("gece")) {
    return "gece";
  }

  return MEAL_TYPES.has(normalized) ? normalized : "unknown";
}

function normalizeConfidence(value) {
  const normalized = normalizeTurkishAscii(value).trim();

  if (normalized === "high") {
    return "high";
  }

  if (normalized === "medium") {
    return "medium";
  }

  return "low";
}

function stripCodeFences(value) {
  const trimmed = asText(value).trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);

  if (match) {
    return asText(match[1]).trim();
  }

  return trimmed;
}

function collectEmbeddedResultText(result) {
  const payloadText = Array.isArray(result?.payloads)
    ? result.payloads
        .filter((payload) => !payload?.isError && typeof payload?.text === "string")
        .map((payload) => payload.text.trim())
        .filter(Boolean)
        .join("\n")
        .trim()
    : "";

  if (payloadText) {
    return payloadText;
  }

  return asNonEmptyString(result?.meta?.finalAssistantVisibleText);
}

function buildEmptyNutritionReference() {
  return {
    version: "0.1",
    unit: "kcal",
    items: [],
  };
}

function parseJsonObjectLenient(rawText) {
  const cleaned = stripCodeFences(rawText);

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }

    throw new Error("Meal parse returned invalid JSON");
  }
}

function escapeRegExp(value) {
  return asText(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isMealCandidateText(text) {
  if (CIGARETTE_COMMANDS.has(text)) {
    return false;
  }

  if (text.length < 3 || text.length > 500) {
    return false;
  }

  return !text.trim().startsWith("/");
}

function buildMealParsePrompt(text) {
  return [
    "You parse a Turkish user message into a semantic meal intent JSON object.",
    "Return JSON only.",
    "No markdown.",
    "No explanation.",
    "Decide whether the message is a logged meal, not a meal log, or needs clarification.",
    "If the user is describing something they ate or drank, intent must be meal_log.",
    'Examples that must be meal_log: "yaklasik 170 gram yedim", "200 gram yedim", "diyorum ki yaklasik 170 gram yedim", "1 adet yedim".',
    "Conversational wrappers like diyorum ki, yaklasik, kadar, sanirim do not change the intent.",
    "If meal type is unknown, use unknown. Do not reject just because kahvalti/ogle/aksam is missing.",
    "If the meal log intent is clear, return one realistic average totalCalories value, not a range.",
    "Estimate calories by considering amount, unit, portion size, and food type together.",
    "If the quantity is in grams, use caloriesPer100g and compute from grams.",
    "If the quantity is in count or piece form, do not apply a 100g value directly to the count. First infer an average edible grams assumption or a per-unit calorie assumption, then compute a realistic average.",
    "If the quantity is a portion, infer a realistic average portion assumption.",
    "Keep assumptions short in calculationNote.",
    "Avoid obviously too high or too low estimates.",
    "If you are unsure, still return a practical average estimate for meal_log, and use confidence medium or low.",
    "If the user is only asking about calories, challenging a calorie estimate, asking a food question, saying they may eat later, or expressing craving, intent must be nutrition_question or not_meal, not meal_log.",
    "Use needs_clarification only when the user seems to be logging food but the content is too unclear to estimate.",
    'Schema keys: intent, mealType, items, totalCalories, confidence, needsClarification, clarificationQuestion.',
    "intent must be one of meal_log, nutrition_question, not_meal, needs_clarification.",
    "mealType must be one of kahvalti, ogle, aksam, ara, unknown.",
    "Each item must have name, quantityText, quantityValue, quantityUnit, assumedTotalGrams, caloriesPer100g, caloriesPerUnit, calculationBasis, estimatedCalories, confidence, calculationNote.",
    "quantityUnit must be one of gram, adet, porsiyon, unknown.",
    "calculationBasis must be one of per_100g_with_assumed_grams, per_unit, per_portion, direct_estimate, unknown.",
    "Use item-level reasoning fields consistently so the calculation can be checked later.",
    "Use integer calories.",
    "confidence must be one of high, medium, low.",
    "Return JSON only.",
    `Message: ${JSON.stringify(text)}`,
  ].join(" ");
}

function buildReportPrompt(reportData) {
  return [
    "Kullanici kisa bir Turkce gunluk rapor istiyor.",
    "Cevap 4-6 satir civarinda olsun.",
    "Giris cumlesi kullanma.",
    "Merhaba, Elbette, iste sana ozel gibi ifadeler kullanma.",
    "Yalniz saglanan JSON veriyi kullan.",
    "Veride olmayan seyi gercek gibi yazma.",
    "Veri yoksa acikca veri yok de.",
    "MEMORY veya baska kaynak varmis gibi davranma.",
    "JSON'u gosterme.",
    "Markdown tablo kullanma.",
    "Telegram uyumlu, kompakt ve net yaz.",
    "Sigara icin dailyCigaretteLimit bir hedef degil, ust limit.",
    "Sigara icin hedef kelimesini kullanma; limit de.",
    "Sigarada daha az her zaman daha iyidir.",
    "Sigara yorumunda hedefe yaklasmak gibi pozitif ifade kullanma.",
    "Sigara kullanim %70 altiysa olumlu ama abartisiz konus: limitin altinda, bugun dusuk gidiyor gibi.",
    "Sigara kullanim %80 ve ustuyse kisa bir uyari ver.",
    "Kalori icin dailyCalories gunluk hedeftir.",
    "Kalori icin hedefi net soyle: ornek Kalori: A/1500 kcal.",
    "Hedef icin olabilir, civarinda olabilir gibi belirsiz dil kullanma.",
    "Gunun saati bilinmedigi icin kalori yorumunda su ana kadar dili kullan.",
    "Ideal, mukemmel, kesin dogru gibi iddiali yorumlar kullanma.",
    "Ogun varsa kisa ve veriye dayali bahset. Ogun yoksa henuz ogun kaydi olmadigini soyle.",
    "Tekrarli dil kullanma.",
    "En sonda tek satirlik kisa yorum ekle.",
    "Su stile yakin kal:",
    "Bugunku durum:",
    "- Sigara: X/Y limit. [kisa yorum]",
    "- Kalori: A/B kcal. [kisa yorum]",
    "- Ogun: N. [kisa ozet]",
    "Yorum: ...",
    `REPORT_JSON: ${JSON.stringify(reportData)}`,
  ].join(" ");
}

function buildDetailedReportPrompt(summary) {
  return [
    "Kullanici Turkce detayli rapor istiyor.",
    "Cevap kompakt ama detayli olsun.",
    "Uzun paragraf yerine baslik ve madde isaretleri kullan.",
    "Giris cumlesi kullanma.",
    "Merhaba, Elbette, iste sana ozel gibi ifadeler kullanma.",
    "Yalniz verilen summary JSON verisini kullan.",
    "Veride olmayan gunleri uydurma.",
    "Veri yoksa acikca veri yok de.",
    "MEMORY.md okumadigini soyleme, ondan bahsetme.",
    "Ham JSON gosterme.",
    "Markdown tablo kullanma.",
    "Telegram uyumlu, okunabilir ve makul uzunlukta yaz.",
    "Su bolumleri sirayla dahil et: Detayli rapor, Bugun, Dun, Bu hafta, Gecen hafta, Kilo, Yorum.",
    "Dun veya gecen hafta verisi yoksa acikca veri yok de.",
    "Sigara icin dailyCigaretteLimit ust limit; daha az sigara daha iyidir.",
    "Sigara icin hedef deme; sigara limiti de.",
    "Sigara icin hedefe yaklastin gibi ifade kullanma.",
    "Sigara dili veriye dayali olsun: limitin altinda, limite yaklasiyor, bugun dusuk gidiyor gibi.",
    "Kalori icin calorieTarget gunluk hedeftir.",
    "Kalori hedefini net soyle: Kalori: A/1500 kcal veya Kalori hedefi: 1500 kcal.",
    "Kalori icin olabilir, civarinda olabilir gibi belirsiz dil kullanma.",
    "Kilo bolumunde latestWeightKg, totalChangeKg, remainingToTargetKg ve varsa changeFromPreviousKg bilgisini kullan.",
    "Kilo kaydi tekse onceki olcum yok de.",
    "Veri sinirli veya eksik gunler varsa en fazla bir kez sonda kisa not dus.",
    "Yorum bolumu 2-4 kisa madde olsun.",
    `SUMMARY_JSON: ${JSON.stringify(summary)}`,
  ].join(" ");
}

function roundWeightKg(value) {
  return Math.round(Number(value) * 10) / 10;
}

function formatWeightKg(value) {
  const rounded = roundWeightKg(value);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatSignedWeightDelta(value) {
  const rounded = roundWeightKg(value);

  if (Math.abs(rounded) < 0.05) {
    return "0 kg";
  }

  const sign = rounded > 0 ? "+" : "-";
  return `${sign}${formatWeightKg(Math.abs(rounded))} kg`;
}

function buildWeightReply(weightState, weightKg) {
  const startWeightKg = safeNumber(weightState?.startWeightKg, PROFILE_DEFAULTS.body.currentWeightKg);
  const targetWeightKg = safeNumber(weightState?.targetWeightKg, PROFILE_DEFAULTS.body.targetWeightKg);
  const deltaFromStart = roundWeightKg(weightKg - startWeightKg);
  const remainingToTarget = Math.max(roundWeightKg(weightKg - targetWeightKg), 0);

  return `Kilo kaydedildi: ${formatWeightKg(weightKg)} kg. Baslangica gore: ${formatSignedWeightDelta(deltaFromStart)}. Hedefe kalan: ${formatWeightKg(remainingToTarget)} kg.`;
}

function parseWeightNumber(text) {
  const match = asText(text).match(/(\d{2,3}(?:[.,]\d+)?)/);

  if (!match) {
    return null;
  }

  const parsed = Number(match[1].replace(",", "."));
  if (!Number.isFinite(parsed)) {
    return null;
  }

  return roundWeightKg(parsed);
}

function analyzeWeightInput(text) {
  const normalized = normalizeTurkishAscii(text);
  const startsWithKilo = normalized.startsWith("kilo");
  const startsWithKilom = normalized.startsWith("kilom");
  const containsKiloyum = normalized.includes("kiloyum");
  const containsKg = /\bkg\b/.test(normalized);
  const weightNumber = parseWeightNumber(normalized);
  const plausible =
    weightNumber !== null &&
    weightNumber >= WEIGHT_MIN_KG &&
    weightNumber <= WEIGHT_MAX_KG;
  const clearWeightPhrase = startsWithKilo || startsWithKilom || containsKiloyum;
  const clearWeightContext = clearWeightPhrase || (containsKg && plausible);

  if (!clearWeightContext) {
    return {
      handled: false,
      valid: false,
    };
  }

  if (!plausible) {
    return {
      handled: true,
      valid: false,
    };
  }

  return {
    handled: true,
    valid: true,
    weightKg: weightNumber,
  };
}

function buildFallbackMealItem(sourceText, totalCalories) {
  return {
    name: asText(sourceText).trim().slice(0, 120) || "meal",
    quantityText: null,
    quantityValue: null,
    quantityUnit: "unknown",
    assumedTotalGrams: null,
    caloriesPer100g: null,
    caloriesPerUnit: null,
    calculationBasis: "direct_estimate",
    estimatedCalories: totalCalories,
    confidence: "medium",
    calculationNote: "fallback direct estimate",
  };
}

function normalizeMealIntent(value, parsed) {
  const normalized = normalizeTurkishAscii(value).replace(/\s+/g, " ").trim();

  if (normalized === "meal_log" || normalized === "meal log") {
    return "meal_log";
  }

  if (normalized === "nutrition_question" || normalized === "nutrition question") {
    return "not_meal";
  }

  if (normalized === "needs_clarification" || normalized === "needs clarification") {
    return "needs_clarification";
  }

  if (parsed?.isMeal === true) {
    return "meal_log";
  }

  if (parsed?.needsClarification === true) {
    return "needs_clarification";
  }

  return "not_meal";
}

function normalizeNullableNumber(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizePositiveNullableNumber(value) {
  const parsed = normalizeNullableNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function normalizeQuantityUnit(value) {
  const normalized = normalizeTurkishAscii(value).replace(/\s+/g, " ").trim();

  if (!normalized) {
    return "unknown";
  }

  if (normalized === "gram" || normalized === "g" || normalized === "gr") {
    return "gram";
  }

  if (normalized === "adet" || normalized === "piece" || normalized === "count") {
    return "adet";
  }

  if (normalized === "porsiyon" || normalized === "portion") {
    return "porsiyon";
  }

  return "unknown";
}

function normalizeCalculationBasis(value) {
  const normalized = normalizeTurkishAscii(value).replace(/\s+/g, "_").trim();

  if (
    normalized === "per_100g_with_assumed_grams" ||
    normalized === "per_unit" ||
    normalized === "per_portion" ||
    normalized === "reference_table" ||
    normalized === "direct_estimate" ||
    normalized === "unknown"
  ) {
    return normalized;
  }

  return "unknown";
}

function normalizeItemForMealRecord(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return null;
  }

  const name = asNonEmptyString(item.name);
  if (!name) {
    return null;
  }

  const quantityText =
    item.quantityText === null || item.quantityText === undefined
      ? null
      : typeof item.quantityText === "string"
        ? asNonEmptyString(item.quantityText) || null
        : null;
  const quantityValue = normalizePositiveNullableNumber(item.quantityValue);
  const quantityUnit = normalizeQuantityUnit(item.quantityUnit);
  const assumedTotalGrams = normalizePositiveNullableNumber(item.assumedTotalGrams);
  const caloriesPer100g = normalizePositiveNullableNumber(item.caloriesPer100g);
  const caloriesPerUnit = normalizePositiveNullableNumber(item.caloriesPerUnit);
  const calculationBasis = normalizeCalculationBasis(item.calculationBasis);
  const estimatedCalories = Math.round(Number(item.calories ?? item.estimatedCalories));
  const confidence = normalizeConfidence(item.confidence);
  const calculationNote = asNonEmptyString(item.calculationNote).slice(0, 160) || "";

  if (!Number.isFinite(estimatedCalories) || estimatedCalories <= 0) {
    return null;
  }

  return {
    name,
    quantityText,
    quantityValue,
    quantityUnit,
    assumedTotalGrams,
    caloriesPer100g,
    caloriesPerUnit,
    calculationBasis,
    estimatedCalories,
    confidence,
    calculationNote,
  };
}

function isLikelyTurkishText(value) {
  const normalized = normalizeTurkishAscii(value).replace(/\s+/g, " ").trim();

  if (!normalized) {
    return false;
  }

  return /(ortalama|yaklasik|adet|gram|porsiyon|varsayim|degisebilir|gore|icin|boyut|pisirme|urun)/.test(
    normalized,
  );
}

function isLikelyEnglishNutritionNote(value) {
  const normalized = normalizeTurkishAscii(value).replace(/\s+/g, " ").trim();

  if (!normalized) {
    return false;
  }

  return /(assumed|based on|estimated based on|typical|portion assumed|serving assumed|approximate serving)/.test(
    normalized,
  );
}

function normalizeNutritionDisplayNote(value) {
  const raw = asNonEmptyString(value).replace(/\s+/g, " ").trim();

  if (!raw) {
    return "";
  }

  if (isLikelyEnglishNutritionNote(raw)) {
    return "";
  }

  if (!isLikelyTurkishText(raw)) {
    return "";
  }

  return raw;
}

function noteAlreadyExpressesUncertainty(note) {
  const normalized = normalizeTurkishAscii(note).replace(/\s+/g, " ").trim();

  if (!normalized) {
    return false;
  }

  return /(degisebilir|gore degisir|farkina gore|boyutuna gore|porsiyon buyuklugune gore|tam\/yarim ayrimina gore)/.test(
    normalized,
  );
}

async function loadNutritionReference(config, api) {
  const workspaceDir = asNonEmptyString(config?.workspaceDir);

  if (!workspaceDir) {
    return buildEmptyNutritionReference();
  }

  const filePath = path.join(workspaceDir, NUTRITION_REFERENCE_RELATIVE_PATH);

  if (
    nutritionReferenceCache.data &&
    nutritionReferenceCache.filePath === filePath
  ) {
    return nutritionReferenceCache.data;
  }

  try {
    if (!(await pathExists(filePath))) {
      const emptyReference = buildEmptyNutritionReference();
      nutritionReferenceCache = { filePath, data: emptyReference };
      return emptyReference;
    }

    const rawReference = JSON.parse(await fs.readFile(filePath, "utf8"));
    const normalizedReference = {
      version: asNonEmptyString(rawReference?.version) || "0.1",
      unit: asNonEmptyString(rawReference?.unit) || "kcal",
      items: Array.isArray(rawReference?.items)
        ? rawReference.items.filter((item) => item && typeof item === "object")
        : [],
    };
    nutritionReferenceCache = {
      filePath,
      data: normalizedReference,
    };
    return normalizedReference;
  } catch {
    api?.logger?.warn?.("shaper-core: nutrition reference load failed");
    const emptyReference = buildEmptyNutritionReference();
    nutritionReferenceCache = { filePath, data: emptyReference };
    return emptyReference;
  }
}

function textMatchesAlias(text, alias) {
  const normalizedText = normalizeTurkishAscii(text).replace(/\s+/g, " ").trim();
  const normalizedAlias = normalizeTurkishAscii(alias).replace(/\s+/g, " ").trim();

  if (!normalizedText || !normalizedAlias) {
    return false;
  }

  if (normalizedText === normalizedAlias) {
    return true;
  }

  return new RegExp(`(^|\\s)${escapeRegExp(normalizedAlias)}(?=\\s|$)`).test(normalizedText);
}

function findNutritionReference(reference, itemNameOrText) {
  const items = Array.isArray(reference?.items) ? reference.items : [];
  const text = asText(itemNameOrText);

  for (const item of items) {
    const aliases = [
      asNonEmptyString(item?.displayNameTr),
      asNonEmptyString(item?.key),
      ...(Array.isArray(item?.aliasesTr) ? item.aliasesTr : []),
    ].filter(Boolean);

    if (aliases.some((alias) => textMatchesAlias(text, alias))) {
      return item;
    }
  }

  return null;
}

function parseNumericToken(value) {
  const normalized = asText(value).replace(",", ".");
  const match = normalized.match(/(\d+(?:\.\d+)?)/);

  if (!match) {
    return null;
  }

  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function detectReferenceUnitMatch(referenceMatch, item, sourceText = "") {
  if (!referenceMatch || typeof referenceMatch !== "object") {
    return null;
  }

  const units =
    referenceMatch.units && typeof referenceMatch.units === "object"
      ? referenceMatch.units
      : {};
  const quantityUnit = normalizeQuantityUnit(item?.quantityUnit);
  const combinedText = [item?.quantityText, item?.name, sourceText]
    .map((value) => normalizeTurkishAscii(value).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ");

  for (const [unitKey, unitDef] of Object.entries(units)) {
    const unitAliases = [
      unitKey,
      asNonEmptyString(unitDef?.labelTr),
    ].filter(Boolean);

    if (
      unitAliases.some(
        (alias) =>
          textMatchesAlias(combinedText, alias) ||
          new RegExp(`(^|\\s)${escapeRegExp(normalizeTurkishAscii(alias))}(?=\\s|$)`).test(
            combinedText,
          ),
      )
    ) {
      return { unitKey, unitDef };
    }
  }

  if (quantityUnit !== "unknown" && units[quantityUnit]) {
    return { unitKey: quantityUnit, unitDef: units[quantityUnit] };
  }

  const defaultUnit = asNonEmptyString(referenceMatch.defaultUnit);
  if (defaultUnit && units[defaultUnit]) {
    return { unitKey: defaultUnit, unitDef: units[defaultUnit] };
  }

  return null;
}

function buildReferenceDrivenItem(item, referenceMatch, sourceText = "") {
  const quantityValue =
    normalizePositiveNullableNumber(item?.quantityValue) ??
    parseNumericToken(item?.quantityText) ??
    parseNumericToken(sourceText);
  const quantityUnit = normalizeQuantityUnit(item?.quantityUnit);

  if (!referenceMatch || !quantityValue || !(referenceMatch.kcalPer100g > 0)) {
    return null;
  }

  if (quantityUnit === "gram") {
    return {
      grams: quantityValue,
      quantityValue,
      quantityUnit: "gram",
      matchedUnitKey: "gram",
    };
  }

  const matchedUnit = detectReferenceUnitMatch(referenceMatch, item, sourceText);

  if (!matchedUnit || !(matchedUnit.unitDef?.grams > 0)) {
    return null;
  }

  return {
    grams: quantityValue * Number(matchedUnit.unitDef.grams),
    quantityValue,
    quantityUnit,
    matchedUnitKey: matchedUnit.unitKey,
    matchedUnitDef: matchedUnit.unitDef,
  };
}

function estimateCaloriesFromReference(item, referenceMatch, sourceText = "") {
  const normalizedReferenceItem = buildReferenceDrivenItem(item, referenceMatch, sourceText);

  if (!normalizedReferenceItem) {
    return null;
  }

  const kcalPer100g = Number(referenceMatch.kcalPer100g);
  const estimatedCalories = Math.round((normalizedReferenceItem.grams * kcalPer100g) / 100);

  if (!Number.isFinite(estimatedCalories) || estimatedCalories <= 0) {
    return null;
  }

  const perUnitCalories =
    normalizedReferenceItem.matchedUnitDef?.grams > 0
      ? Math.round((Number(normalizedReferenceItem.matchedUnitDef.grams) * kcalPer100g) / 100)
      : null;

  return {
    estimatedCalories,
    assumedTotalGrams: roundToOneDecimal(normalizedReferenceItem.grams),
    caloriesPer100g: Math.round(kcalPer100g),
    caloriesPerUnit: perUnitCalories,
    quantityValue: normalizedReferenceItem.quantityValue,
    quantityUnit:
      normalizedReferenceItem.quantityUnit === "unknown" &&
      normalizedReferenceItem.matchedUnitKey === "porsiyon"
        ? "porsiyon"
        : normalizedReferenceItem.quantityUnit === "unknown"
          ? normalizeQuantityUnit(referenceMatch.defaultUnit)
          : normalizedReferenceItem.quantityUnit,
    calculationBasis: "reference_table",
    confidence: normalizeConfidence(referenceMatch.confidence),
    calculationNote: asNonEmptyString(referenceMatch.noteTr).slice(0, 160) || "",
    matchedUnitLabel:
      asNonEmptyString(normalizedReferenceItem.matchedUnitDef?.labelTr) ||
      asNonEmptyString(normalizedReferenceItem.matchedUnitKey),
  };
}

function applyReferenceEstimatesToEntry(entry, reference, sourceText = "") {
  if (!entry || typeof entry !== "object") {
    return entry;
  }

  const items = Array.isArray(entry.items) ? entry.items.map((item) => ({ ...item })) : [];
  if (items.length === 0) {
    return entry;
  }

  let changed = false;
  const adjustedItems = items.map((item) => {
    const referenceMatch =
      findNutritionReference(reference, item?.name) ||
      findNutritionReference(reference, `${item?.quantityText || ""} ${item?.name || ""}`) ||
      findNutritionReference(reference, sourceText);
    const referenceEstimate = estimateCaloriesFromReference(item, referenceMatch, sourceText);

    if (!referenceEstimate) {
      return item;
    }

    changed = true;
    return {
      ...item,
      quantityValue: referenceEstimate.quantityValue,
      quantityUnit: referenceEstimate.quantityUnit,
      assumedTotalGrams: referenceEstimate.assumedTotalGrams,
      caloriesPer100g: referenceEstimate.caloriesPer100g,
      caloriesPerUnit: referenceEstimate.caloriesPerUnit,
      calculationBasis: referenceEstimate.calculationBasis,
      estimatedCalories: referenceEstimate.estimatedCalories,
      confidence: referenceEstimate.confidence,
      calculationNote: referenceEstimate.calculationNote,
    };
  });

  if (!changed) {
    return entry;
  }

  const totalCalories = Math.round(
    adjustedItems.reduce((sum, item) => sum + safeNumber(item?.estimatedCalories, 0), 0),
  );

  return {
    ...entry,
    items: adjustedItems,
    totalCalories,
    confidence: entry.confidence === "high" ? "medium" : entry.confidence,
  };
}

function inferQuantityUnitFromText(text) {
  const normalized = normalizeTurkishAscii(text);

  if (/\b(\d+(?:[.,]\d+)?)\s*(g|gr|gram)\b/.test(normalized)) {
    return "gram";
  }

  if (/\b(\d+(?:[.,]\d+)?)\s*porsiyon\b/.test(normalized)) {
    return "porsiyon";
  }

  if (/\b(\d+(?:[.,]\d+)?)\s*(adet|tane)\b/.test(normalized)) {
    return "adet";
  }

  return "unknown";
}

function buildReferenceOnlyNutritionEstimate(text, reference) {
  const referenceMatch = findNutritionReference(reference, text);

  if (!referenceMatch) {
    return null;
  }

  const quantityValue = parseNumericToken(text);

  if (!quantityValue) {
    return null;
  }

  const item = {
    name: asNonEmptyString(referenceMatch.displayNameTr) || "urun",
    quantityText: String(quantityValue),
    quantityValue,
    quantityUnit: inferQuantityUnitFromText(text),
    assumedTotalGrams: null,
    caloriesPer100g: null,
    caloriesPerUnit: null,
    calculationBasis: "unknown",
    estimatedCalories: 1,
    confidence: normalizeConfidence(referenceMatch.confidence),
    calculationNote: asNonEmptyString(referenceMatch.noteTr).slice(0, 160) || "",
  };
  const referenceEstimate = estimateCaloriesFromReference(item, referenceMatch, text);

  if (!referenceEstimate) {
    return null;
  }

  return {
    intent: "nutrition_answer",
    questionType: "calorie_estimate",
    items: [
      {
        ...item,
        quantityUnit: referenceEstimate.quantityUnit,
        assumedTotalGrams: referenceEstimate.assumedTotalGrams,
        caloriesPer100g: referenceEstimate.caloriesPer100g,
        caloriesPerUnit: referenceEstimate.caloriesPerUnit,
        calculationBasis: referenceEstimate.calculationBasis,
        estimatedCalories: referenceEstimate.estimatedCalories,
        confidence: referenceEstimate.confidence,
        calculationNote: referenceEstimate.calculationNote,
      },
    ],
    totalCalories: referenceEstimate.estimatedCalories,
    confidence: referenceEstimate.confidence,
    answerNote: asNonEmptyString(referenceMatch.noteTr).slice(0, 160) || "",
  };
}

function applyCalorieSanityChecks(parsedMeal, sourceText) {
  if (!parsedMeal || typeof parsedMeal !== "object") {
    return parsedMeal;
  }

  const mealItems = Array.isArray(parsedMeal.items) ? parsedMeal.items : [];
  const normalizedItems = mealItems.map((item) => ({ ...item }));

  if (normalizedItems.length === 0) {
    return parsedMeal;
  }

  let changed = false;
  const adjustedItems = normalizedItems.map((item) => {
    const nextItem = {
      ...item,
      estimatedCalories: Math.round(Number(item?.estimatedCalories)),
    };
    const basis = normalizeCalculationBasis(nextItem.calculationBasis);
    let expectedCalories = null;

    if (
      (basis === "per_100g_with_assumed_grams" || basis === "reference_table") &&
      nextItem.assumedTotalGrams > 0 &&
      nextItem.caloriesPer100g > 0
    ) {
      expectedCalories = Math.round(
        (Number(nextItem.assumedTotalGrams) * Number(nextItem.caloriesPer100g)) / 100,
      );
    } else if (
      basis === "per_unit" &&
      nextItem.quantityValue > 0 &&
      nextItem.caloriesPerUnit > 0
    ) {
      expectedCalories = Math.round(
        Number(nextItem.quantityValue) * Number(nextItem.caloriesPerUnit),
      );
    }

    if (
      expectedCalories !== null &&
      expectedCalories > 0 &&
      Number.isFinite(nextItem.estimatedCalories) &&
      nextItem.estimatedCalories > 0 &&
      (nextItem.estimatedCalories > expectedCalories * 1.35 ||
        nextItem.estimatedCalories < expectedCalories * 0.65)
    ) {
      nextItem.estimatedCalories = expectedCalories;
      if (nextItem.confidence === "high") {
        nextItem.confidence = "medium";
      }
      changed = true;
    }

    return nextItem;
  });

  const validAdjustedItems = adjustedItems.filter(
    (item) => Number.isFinite(item.estimatedCalories) && item.estimatedCalories > 0,
  );
  const itemCaloriesSum = Math.round(
    validAdjustedItems.reduce((sum, item) => sum + item.estimatedCalories, 0),
  );
  const currentCalories = Math.round(Number(parsedMeal.totalCalories));

  if (!Number.isFinite(currentCalories) || currentCalories <= 0) {
    return {
      ...parsedMeal,
      items: adjustedItems,
      totalCalories: itemCaloriesSum,
      confidence: parsedMeal.confidence === "high" ? "medium" : parsedMeal.confidence,
    };
  }

  let totalCalories = currentCalories;
  let confidence = parsedMeal.confidence;

  if (itemCaloriesSum > 0) {
    if (
      currentCalories > itemCaloriesSum * 1.35 ||
      currentCalories < itemCaloriesSum * 0.65
    ) {
      totalCalories = itemCaloriesSum;
      if (confidence === "high") {
        confidence = "medium";
      }
      changed = true;
    }
  }

  if (!changed) {
    return parsedMeal;
  }

  return {
    ...parsedMeal,
    items: adjustedItems,
    totalCalories,
    confidence,
  };
}

function isNutritionQuestionText(text) {
  const normalized = normalizeTurkishAscii(text).replace(/\s+/g, " ").trim();

  if (!normalized || normalized.length < 3) {
    return false;
  }

  const questionPatterns = [
    /\bkalori\b/,
    /\bkcal\b/,
    /\bkalorisi ne kadar\b/,
    /\bkac kalori\b/,
    /\bdogru mu\b/,
    /\bemin misin\b/,
    /\bfazla degil mi\b/,
    /\bbu fazla\b/,
    /\bbu kalori\b/,
  ];

  return questionPatterns.some((pattern) => pattern.test(normalized));
}

function buildNutritionEstimatePrompt(text, context) {
  return [
    "You parse and estimate a Turkish nutrition or calorie question into structured JSON.",
    "Return JSON only.",
    "No markdown.",
    "No explanation.",
    "This is a no-write nutrition answer flow. Do not log, edit, or imply data was written.",
    "If the user is asking for calories or challenging a previous estimate, intent must be nutrition_answer.",
    "questionType must be one of calorie_estimate, calorie_challenge, general_nutrition.",
    "For calorie estimates, produce one practical average totalCalories value when enough quantity context exists.",
    "Estimate using amount, gram, count, portion size, cooking method, and product type together.",
    "If the quantity is in grams, use caloriesPer100g and compute from grams.",
    "If the quantity is in count or portion form, do not apply a 100g value directly to that count or portion. First infer an average edible grams assumption or a per-unit calorie assumption, then compute.",
    "Keep assumptions short in calculationNote and answerNote.",
    "If uncertain, still provide a practical average estimate and use confidence medium or low.",
    "Do not use wide ranges unless the question is too vague to estimate.",
    "If the message is about a previous logged meal, use the provided recent meal context only as context.",
    'Schema keys: intent, questionType, items, totalCalories, confidence, answerNote.',
    "intent must be nutrition_answer.",
    "Each item must have name, quantityText, quantityValue, quantityUnit, assumedTotalGrams, caloriesPer100g, caloriesPerUnit, calculationBasis, estimatedCalories, confidence, calculationNote.",
    "quantityUnit must be one of gram, adet, porsiyon, unknown.",
    "calculationBasis must be one of per_100g_with_assumed_grams, per_unit, per_portion, direct_estimate, unknown.",
    "Use integer calories where applicable.",
    `Recent meal context JSON: ${JSON.stringify(context)}`,
    `User message: ${JSON.stringify(text)}`,
  ].join(" ");
}

function buildRecentMealContext(today) {
  const meals = Array.isArray(today?.meals) ? today.meals.slice(-3) : [];

  return meals.map((meal) => ({
    mealType: normalizeMealType(meal?.mealType),
    sourceText: asText(meal?.sourceText).slice(0, 160),
    totalCalories: safeNumber(meal?.totalCalories, 0),
    items: Array.isArray(meal?.items)
      ? meal.items.slice(0, 4).map((item) => ({
          name: asText(item?.name).slice(0, 80),
          quantityText: asText(item?.quantityText).slice(0, 80) || null,
          estimatedCalories: safeNumber(item?.estimatedCalories, 0),
        }))
      : [],
  }));
}

function buildDeterministicNutritionFallback(text, recentMeals) {
  const normalized = normalizeTurkishAscii(text);
  const lastMeal = Array.isArray(recentMeals) && recentMeals.length > 0
    ? recentMeals[recentMeals.length - 1]
    : null;

  if (/\bemin misin\b|\bdogru mu\b|\bfazla degil mi\b/.test(normalized) && lastMeal) {
    return `Son kayit yaklasik ${safeNumber(lastMeal.totalCalories, 0)} kcal gorunuyor. Net hesap icin miktar, gram/adet ve pisirme veya urun turu gerekir. Son kayit yuksek gorunuyorsa duzeltme komutu sonraki adimda eklenebilir.`;
  }

  if (/\bkac kalori\b|\bkalorisi ne kadar\b|\bkalori\b/.test(normalized)) {
    return "Ortalama hesap icin miktar ve birim bilgisi gerekir; gram/adet/porsiyon yazarsan daha net hesaplayabilirim.";
  }

  return "Ortalama hesap icin miktar ve birim bilgisi gerekir; gram/adet/porsiyon yazarsan daha net hesaplayabilirim.";
}

function parseNutritionEstimateResult(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const intent = normalizeTurkishAscii(raw.intent).replace(/\s+/g, "_").trim();
  if (intent !== "nutrition_answer") {
    return null;
  }

  const questionType = normalizeTurkishAscii(raw.questionType).replace(/\s+/g, "_").trim();
  const normalizedQuestionType =
    questionType === "calorie_estimate" ||
    questionType === "calorie_challenge" ||
    questionType === "general_nutrition"
      ? questionType
      : "general_nutrition";
  const confidence = normalizeConfidence(raw.confidence);
  const answerNote = asNonEmptyString(raw.answerNote).slice(0, 160) || "";
  const items = Array.isArray(raw.items)
    ? raw.items.map((item) => normalizeItemForMealRecord(item)).filter(Boolean)
    : [];
  const summedCalories = Math.round(
    items.reduce((sum, item) => sum + safeNumber(item?.estimatedCalories, 0), 0),
  );
  let totalCalories = Math.round(Number(raw.totalCalories));

  if (!Number.isFinite(totalCalories) || totalCalories <= 0) {
    totalCalories = summedCalories > 0 ? summedCalories : null;
  }

  return {
    intent: "nutrition_answer",
    questionType: normalizedQuestionType,
    items,
    totalCalories,
    confidence,
    answerNote,
  };
}

function buildNutritionAnswerSubject(estimate, sourceText) {
  const firstItem =
    Array.isArray(estimate?.items) && estimate.items.length > 0 ? estimate.items[0] : null;
  const quantityText = asNonEmptyString(firstItem?.quantityText);
  const name = asNonEmptyString(firstItem?.name);

  if (quantityText && name) {
    const normalizedQuantity = normalizeTurkishAscii(quantityText);
    const normalizedName = normalizeTurkishAscii(name);

    if (normalizedQuantity.includes(normalizedName)) {
      return quantityText;
    }

    return `${quantityText} ${name}`.trim();
  }

  if (quantityText) {
    return quantityText;
  }

  if (name) {
    return name;
  }

  return asText(sourceText).trim().slice(0, 80) || "bu miktar";
}

function renderNutritionEstimateAnswer(estimate, sourceText) {
  if (!estimate || typeof estimate !== "object") {
    return buildDeterministicNutritionFallback(sourceText, []);
  }

  const parsedForSanity = applyCalorieSanityChecks(
    {
      items: Array.isArray(estimate.items) ? estimate.items : [],
      totalCalories: estimate.totalCalories,
      confidence: estimate.confidence,
    },
    sourceText,
  );
  const totalCalories = Math.round(Number(parsedForSanity?.totalCalories));
  const itemNotes = Array.isArray(parsedForSanity?.items)
    ? parsedForSanity.items
        .map((item) => normalizeNutritionDisplayNote(item?.calculationNote))
        .filter(Boolean)
    : [];
  const note =
    normalizeNutritionDisplayNote(estimate.answerNote) ||
    itemNotes[0] ||
    "";
  const confidence = normalizeConfidence(parsedForSanity?.confidence ?? estimate.confidence);
  const subject = buildNutritionAnswerSubject(parsedForSanity, sourceText);

  if (!Number.isFinite(totalCalories) || totalCalories <= 0) {
    return "Ortalama hesap icin miktar ve birim bilgisi gerekir; gram/adet/porsiyon yazarsan daha net hesaplayabilirim.";
  }

  const lines = [`${subject} icin ortalama tahminim ~${totalCalories} kcal.`];
  const noteHasUncertainty = noteAlreadyExpressesUncertainty(note);

  if (note) {
    if (noteHasUncertainty) {
      lines.push(note);
    } else {
      lines.push(`Varsayim: ${note}`);
    }
  }

  if ((confidence === "medium" || confidence === "low") && !noteHasUncertainty) {
    lines.push("Porsiyon/boyut farkina gore degisebilir.");
  } else if (!note) {
    lines.push("Porsiyon/boyut farkina gore degisebilir.");
  }

  return lines.join(" ");
}

function buildMealClarificationText(parsed) {
  const question = asNonEmptyString(parsed?.clarificationQuestion);
  return question ? question.slice(0, 160) : UNCLEAR_MEAL_TEXT;
}

function validateMealParse(parsed, sourceText) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const intent = normalizeMealIntent(parsed.intent, parsed);
  const mealType = normalizeMealType(parsed.mealType);
  const confidence = normalizeConfidence(parsed.confidence);
  const items = [];

  if (Array.isArray(parsed.items)) {
    for (const item of parsed.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }

      const normalizedItem = normalizeItemForMealRecord(item);

      if (normalizedItem) {
        items.push(normalizedItem);
      }
    }
  }

  const summedCalories = items.reduce(
    (sum, item) => sum + safeNumber(item.estimatedCalories, 0),
    0,
  );
  let totalCalories = Math.round(Number(parsed.totalCalories));

  if (!Number.isFinite(totalCalories) || totalCalories <= 0) {
    totalCalories = summedCalories > 0 ? summedCalories : 0;
  }

  if (intent === "not_meal") {
    return {
      status: "not_meal",
    };
  }

  if (intent === "needs_clarification") {
    return {
      status: "needs_clarification",
      text: buildMealClarificationText(parsed),
    };
  }

  if (totalCalories <= 0) {
    return {
      status: "needs_clarification",
      text: buildMealClarificationText(parsed),
    };
  }

  const mealItems = items.length > 0 ? items : [buildFallbackMealItem(sourceText, totalCalories)];

  if (confidence === "low") {
    return {
      status: "needs_clarification",
      text: buildMealClarificationText(parsed),
    };
  }

  return {
    status: "meal_log",
    meal: {
      mealType,
      items: mealItems,
      totalCalories,
      confidence,
    },
  };
}

function currentIsoTimestamp() {
  return new Date().toISOString();
}

function currentDateInTimezone(timezone, date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;

  if (!year || !month || !day) {
    throw new Error(`Unable to resolve date for timezone ${timezone}`);
  }

  return `${year}-${month}-${day}`;
}

function trackingDateInTimezone(
  timezone,
  date = new Date(),
  boundaryHour = TRACKING_DAY_BOUNDARY_HOUR,
) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const hourPart = parts.find((part) => part.type === "hour")?.value;
  const hour = Number(hourPart);

  if (!Number.isInteger(hour)) {
    throw new Error(`Unable to resolve hour for timezone ${timezone}`);
  }

  const currentDate = currentDateInTimezone(timezone, date);
  return hour < boundaryHour ? addDaysToIsoDate(currentDate, -1) : currentDate;
}

function isIsoDateString(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(asText(value));
}

function isoDateToUtcDate(isoDate) {
  const match = asText(isoDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (!match) {
    throw new Error(`Invalid ISO date: ${asText(isoDate)}`);
  }

  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

function utcDateToIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDaysToIsoDate(isoDate, dayCount) {
  const date = isoDateToUtcDate(isoDate);
  date.setUTCDate(date.getUTCDate() + dayCount);
  return utcDateToIsoDate(date);
}

function listIsoDates(startDate, endDate) {
  if (!isIsoDateString(startDate) || !isIsoDateString(endDate) || startDate > endDate) {
    return [];
  }

  const dates = [];
  let current = startDate;

  while (current <= endDate) {
    dates.push(current);
    current = addDaysToIsoDate(current, 1);
  }

  return dates;
}

function getWeekStartMonday(isoDate) {
  const date = isoDateToUtcDate(isoDate);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  return addDaysToIsoDate(isoDate, -mondayOffset);
}

function buildTodayState(date, updatedAt) {
  return {
    date,
    cigarettes: 0,
    caloriesIn: 0,
    caloriesOut: null,
    meals: [],
    updatedAt,
  };
}

function buildDailySnapshot(today, updatedAt) {
  const caloriesIn = safeNumber(today?.caloriesIn, 0);
  const caloriesOut =
    today?.caloriesOut === null || today?.caloriesOut === undefined
      ? null
      : safeNumber(today.caloriesOut, 0);

  return {
    date: asText(today?.date),
    summary: {
      cigarettes: safeNumber(today?.cigarettes, 0),
      caloriesIn,
      caloriesOut,
      netCalories: caloriesOut === null ? null : caloriesIn - caloriesOut,
    },
    meals: Array.isArray(today?.meals) ? today.meals : [],
    closed: true,
    updatedAt,
  };
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function ensureDataDirs(dataRoot) {
  await fs.mkdir(dataRoot, { recursive: true });
  await fs.mkdir(path.join(dataRoot, "daily"), { recursive: true });
  await fs.mkdir(path.join(dataRoot, "events"), { recursive: true });
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw);
}

async function readJsonIfExists(filePath) {
  if (!(await pathExists(filePath))) {
    return null;
  }

  return readJson(filePath);
}

async function writeJsonAtomic(filePath, value) {
  const dirPath = path.dirname(filePath);
  const tempPath = path.join(
    dirPath,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const payload = `${JSON.stringify(value, null, 2)}\n`;

  await fs.writeFile(tempPath, payload, "utf8");
  await fs.rename(tempPath, filePath);
}

async function appendJsonLine(filePath, value) {
  await fs.appendFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

async function readJsonLinesIfExists(filePath) {
  if (!(await pathExists(filePath))) {
    return [];
  }

  const raw = await fs.readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function ensureProfile(profilePath, nowIso) {
  if (await pathExists(profilePath)) {
    return readJson(profilePath);
  }

  const profile = {
    ...PROFILE_DEFAULTS,
    meta: {
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  };

  await writeJsonAtomic(profilePath, profile);
  return profile;
}

async function ensureToday(todayPath, timezone, nowIso) {
  if (await pathExists(todayPath)) {
    return readJson(todayPath);
  }

  const today = buildTodayState(trackingDateInTimezone(timezone), nowIso);
  await writeJsonAtomic(todayPath, today);
  return today;
}

async function rolloverTodayIfNeeded(today, paths, timezone, nowIso) {
  const currentDate = trackingDateInTimezone(timezone);

  if (asText(today?.date) === currentDate) {
    return today;
  }

  if (asText(today?.date)) {
    const snapshotPath = path.join(paths.dailyDir, `${today.date}.json`);
    const snapshot = buildDailySnapshot(today, nowIso);
    await writeJsonAtomic(snapshotPath, snapshot);
  }

  const freshToday = buildTodayState(currentDate, nowIso);
  await writeJsonAtomic(paths.todayPath, freshToday);
  return freshToday;
}

function buildDataPaths(workspaceDir) {
  const dataRoot = path.join(workspaceDir, "data");

  return {
    dataRoot,
    bridgeDir: path.join(workspaceDir, "bridge"),
    bridgePath: path.join(workspaceDir, "bridge", "SHAPER_DAILY_BRIDGE.md"),
    profilePath: path.join(dataRoot, "profile.json"),
    todayPath: path.join(dataRoot, "today.json"),
    weightPath: path.join(dataRoot, "weight.json"),
    dailyDir: path.join(dataRoot, "daily"),
    eventsDir: path.join(dataRoot, "events"),
  };
}

async function ensureCurrentState(config, nowIso) {
  const paths = buildDataPaths(config.workspaceDir);

  await ensureDataDirs(paths.dataRoot);

  const profile = await ensureProfile(paths.profilePath, nowIso);
  let today = await ensureToday(paths.todayPath, config.timezone, nowIso);
  today = await rolloverTodayIfNeeded(today, paths, config.timezone, nowIso);

  return { paths, profile, today };
}

async function loadReportState(config) {
  const nowIso = currentIsoTimestamp();
  const paths = buildDataPaths(config.workspaceDir);
  const currentDate = trackingDateInTimezone(config.timezone);
  const hasProfile = await pathExists(paths.profilePath);
  const hasToday = await pathExists(paths.todayPath);

  if (!hasProfile || !hasToday) {
    return ensureCurrentState(config, nowIso);
  }

  const profile = await readJson(paths.profilePath);
  const today = await readJson(paths.todayPath);

  if (asText(today?.date) !== currentDate) {
    return ensureCurrentState(config, nowIso);
  }

  return { paths, profile, today };
}

async function ensureWeightState(config, nowIso) {
  const paths = buildDataPaths(config.workspaceDir);

  await ensureDataDirs(paths.dataRoot);

  const profile = await ensureProfile(paths.profilePath, nowIso);
  const startWeightKg = safeNumber(profile?.body?.currentWeightKg, PROFILE_DEFAULTS.body.currentWeightKg);
  const targetWeightKg = safeNumber(profile?.body?.targetWeightKg, PROFILE_DEFAULTS.body.targetWeightKg);

  if (await pathExists(paths.weightPath)) {
    const weight = await readJson(paths.weightPath);
    return { paths, profile, weight };
  }

  const weight = {
    unit: "kg",
    startWeightKg,
    targetWeightKg,
    entries: [],
    updatedAt: nowIso,
  };

  await writeJsonAtomic(paths.weightPath, weight);
  return { paths, profile, weight };
}

function normalizeAssistantReportText(value) {
  return stripCodeFences(asText(value))
    .replace(/\r\n/g, "\n")
    .trim();
}

function isUsableReportText(value) {
  const text = normalizeAssistantReportText(value);

  if (!text) {
    return false;
  }

  if (text.startsWith("{") || text.startsWith("[")) {
    return false;
  }

  if (text.includes("REPORT_JSON") || text.includes("\"today\"") || text.includes("\"targets\"")) {
    return false;
  }

  return true;
}

function buildReportData(profile, today) {
  const meals = Array.isArray(today?.meals) ? today.meals : [];

  return {
    date: asText(today?.date),
    targets: {
      dailyCigaretteLimit: safeNumber(profile?.targets?.dailyCigaretteLimit, PROFILE_DEFAULTS.targets.dailyCigaretteLimit),
      dailyCalories: safeNumber(profile?.targets?.dailyCalories, PROFILE_DEFAULTS.targets.dailyCalories),
    },
    today: {
      cigarettes: safeNumber(today?.cigarettes, 0),
      caloriesIn: safeNumber(today?.caloriesIn, 0),
      caloriesOut:
        today?.caloriesOut === null || today?.caloriesOut === undefined
          ? null
          : safeNumber(today.caloriesOut, 0),
      mealCount: meals.length,
      meals: meals.slice(0, 8).map((meal) => ({
        mealType: normalizeMealType(meal?.mealType),
        totalCalories: safeNumber(meal?.totalCalories, 0),
        items: Array.isArray(meal?.items)
          ? meal.items.slice(0, 6).map((item) => ({
              name: asText(item?.name).trim(),
              estimatedCalories: safeNumber(item?.estimatedCalories, 0),
            }))
          : [],
      })),
    },
  };
}

function mergeProfileDefaults(profile) {
  const source =
    profile && typeof profile === "object" && !Array.isArray(profile) ? profile : {};

  return {
    ...PROFILE_DEFAULTS,
    ...source,
    user: {
      ...PROFILE_DEFAULTS.user,
      ...(source.user && typeof source.user === "object" ? source.user : {}),
    },
    targets: {
      ...PROFILE_DEFAULTS.targets,
      ...(source.targets && typeof source.targets === "object" ? source.targets : {}),
    },
    body: {
      ...PROFILE_DEFAULTS.body,
      ...(source.body && typeof source.body === "object" ? source.body : {}),
    },
  };
}

function formatMealTypeLabel(mealType) {
  const normalized = normalizeMealType(mealType);

  if (normalized === "kahvalti") {
    return "Kahvalti";
  }

  if (normalized === "ogle") {
    return "Ogle";
  }

  if (normalized === "aksam") {
    return "Aksam";
  }

  if (normalized === "gece") {
    return "Gece";
  }

  if (normalized === "ara_ogun") {
    return "Ara ogun";
  }

  return "Ogun";
}

function buildMealSummaryText(meal) {
  const label = formatMealTypeLabel(meal?.mealType);
  const itemNames = Array.isArray(meal?.items)
    ? meal.items
        .map((item) => asNonEmptyString(item?.name))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const totalCalories = safeNumber(meal?.totalCalories, 0);
  const detailSource = itemNames.length
    ? itemNames.join(", ")
    : asNonEmptyString(meal?.sourceText).slice(0, 80);
  const detail = detailSource ? `: ${detailSource}` : "";
  const caloriesPart = totalCalories > 0 ? ` (~${totalCalories} kcal)` : "";

  return `${label}${detail}${caloriesPart}`;
}

function buildEmptyDailySummary(date) {
  return {
    date,
    cigarettes: 0,
    caloriesIn: 0,
    mealCount: 0,
    mealsSummary: [],
  };
}

function normalizeDailySummaryRecord(rawRecord, fallbackDate) {
  if (!rawRecord || typeof rawRecord !== "object" || Array.isArray(rawRecord)) {
    return null;
  }

  const date = asText(rawRecord?.date || fallbackDate).trim();

  if (!isIsoDateString(date)) {
    return null;
  }

  const summary =
    rawRecord.summary && typeof rawRecord.summary === "object" ? rawRecord.summary : {};
  const meals = Array.isArray(rawRecord?.meals) ? rawRecord.meals : [];

  return {
    date,
    cigarettes: safeNumber(summary?.cigarettes ?? rawRecord?.cigarettes, 0),
    caloriesIn: safeNumber(summary?.caloriesIn ?? rawRecord?.caloriesIn, 0),
    mealCount: meals.length,
    mealsSummary: meals.slice(0, 8).map((meal) => buildMealSummaryText(meal)),
  };
}

async function readDailySummaries(dailyDir) {
  if (!(await pathExists(dailyDir))) {
    return [];
  }

  const fileNames = (await fs.readdir(dailyDir))
    .filter((fileName) => fileName.endsWith(".json"))
    .sort();
  const records = await Promise.all(
    fileNames.map(async (fileName) => {
      const daily = await readJson(path.join(dailyDir, fileName));
      return normalizeDailySummaryRecord(daily, fileName.slice(0, -5));
    }),
  );

  return records.filter(Boolean);
}

function buildDetailedDayMap(today, currentDate, dailyRecords) {
  const dayMap = new Map();

  for (const record of dailyRecords) {
    if (record?.date) {
      dayMap.set(record.date, record);
    }
  }

  const todayRecord = normalizeDailySummaryRecord(today, currentDate);
  let todayDataDateMismatch = null;
  let todaySummary = buildEmptyDailySummary(currentDate);

  if (todayRecord?.date) {
    dayMap.set(todayRecord.date, todayRecord);

    if (todayRecord.date === currentDate) {
      todaySummary = todayRecord;
    } else {
      todayDataDateMismatch = todayRecord.date;
    }
  }

  return {
    dayMap,
    todaySummary,
    todayDataDateMismatch,
  };
}

function buildAggregateSummary(dayMap, startDate, endDate) {
  const dates = listIsoDates(startDate, endDate);
  let totalCigarettes = 0;
  let totalCaloriesIn = 0;
  let mealCount = 0;
  const availableDates = [];

  for (const date of dates) {
    const record = dayMap.get(date);

    if (!record) {
      continue;
    }

    availableDates.push(date);
    totalCigarettes += safeNumber(record.cigarettes, 0);
    totalCaloriesIn += safeNumber(record.caloriesIn, 0);
    mealCount += safeNumber(record.mealCount, 0);
  }

  const availableDayCount = availableDates.length;

  return {
    startDate,
    endDate,
    dateRange: `${startDate} - ${endDate}`,
    availableDayCount,
    totalCigarettes,
    averageCigarettes:
      availableDayCount > 0 ? roundToOneDecimal(totalCigarettes / availableDayCount) : null,
    totalCaloriesIn,
    averageCaloriesIn:
      availableDayCount > 0 ? roundToOneDecimal(totalCaloriesIn / availableDayCount) : null,
    mealCount,
    availableDates,
  };
}

function buildWeightTrendSummary(weightState) {
  const startWeightKg = roundWeightKg(
    safeNumber(weightState?.startWeightKg, PROFILE_DEFAULTS.body.currentWeightKg),
  );
  const targetWeightKg = roundWeightKg(
    safeNumber(weightState?.targetWeightKg, PROFILE_DEFAULTS.body.targetWeightKg),
  );
  const rawEntries = Array.isArray(weightState?.entries) ? weightState.entries : [];
  const entries = rawEntries
    .map((entry) => ({
      date: asText(entry?.date).trim(),
      weightKg: roundWeightKg(Number(entry?.weightKg)),
    }))
    .filter((entry) => isIsoDateString(entry.date) && Number.isFinite(entry.weightKg))
    .sort((left, right) => left.date.localeCompare(right.date));

  if (entries.length === 0) {
    return {
      startWeightKg,
      targetWeightKg,
      latestWeightKg: null,
      latestDate: null,
      totalChangeKg: null,
      remainingToTargetKg: null,
      entryCount: 0,
      entries: [],
      changeFromPreviousKg: null,
      dayByDayChange: [],
    };
  }

  const latestEntry = entries[entries.length - 1];
  const totalChangeKg = roundWeightKg(latestEntry.weightKg - startWeightKg);
  const remainingToTargetKg = Math.max(
    roundWeightKg(latestEntry.weightKg - targetWeightKg),
    0,
  );
  const dayByDayChange = entries.map((entry, index) => {
    const previousEntry = index > 0 ? entries[index - 1] : null;

    return {
      date: entry.date,
      weightKg: entry.weightKg,
      changeFromPreviousKg: previousEntry
        ? roundWeightKg(entry.weightKg - previousEntry.weightKg)
        : null,
    };
  });

  return {
    startWeightKg,
    targetWeightKg,
    latestWeightKg: latestEntry.weightKg,
    latestDate: latestEntry.date,
    totalChangeKg,
    remainingToTargetKg,
    entryCount: entries.length,
    entries,
    changeFromPreviousKg:
      dayByDayChange.length > 1
        ? dayByDayChange[dayByDayChange.length - 1].changeFromPreviousKg
        : null,
    dayByDayChange,
  };
}

function findWeightEntryForDate(weightState, isoDate) {
  const entries = Array.isArray(weightState?.entries) ? weightState.entries : [];
  const matchingEntries = entries
    .map((entry) => ({
      date: asText(entry?.date).trim(),
      weightKg: roundWeightKg(Number(entry?.weightKg)),
      ts: asText(entry?.ts).trim(),
    }))
    .filter(
      (entry) =>
        entry.date === isoDate &&
        Number.isFinite(entry.weightKg),
    )
    .sort((left, right) => left.ts.localeCompare(right.ts));

  return matchingEntries.length > 0 ? matchingEntries[matchingEntries.length - 1] : null;
}

function buildBridgeStatus(actualValue, targetValue, overLabel, underLabel) {
  if (!Number.isFinite(actualValue) || !Number.isFinite(targetValue)) {
    return "unknown";
  }

  if (actualValue === targetValue) {
    return "at_limit";
  }

  return actualValue > targetValue ? overLabel : underLabel;
}

function buildDailyBridgeMarkdown({ closingDate, nextTrackingDate, closedAt, timezone, profile, snapshot, weight }) {
  const cigarettes = safeNumber(snapshot?.summary?.cigarettes, 0);
  const cigaretteLimit = safeNumber(profile?.targets?.dailyCigaretteLimit, PROFILE_DEFAULTS.targets.dailyCigaretteLimit);
  const caloriesIn = safeNumber(snapshot?.summary?.caloriesIn, 0);
  const calorieTarget = safeNumber(profile?.targets?.dailyCalories, PROFILE_DEFAULTS.targets.dailyCalories);
  const caloriesOutRaw = snapshot?.summary?.caloriesOut;
  const caloriesOut =
    caloriesOutRaw === null || caloriesOutRaw === undefined
      ? "unknown"
      : String(safeNumber(caloriesOutRaw, 0));
  const mealCount = Array.isArray(snapshot?.meals) ? snapshot.meals.length : 0;
  const weightEntry = findWeightEntryForDate(weight, closingDate);
  const latestWeightText = weightEntry ? String(weightEntry.weightKg) : "unknown";
  const weightLoggedToday = weightEntry ? "yes" : "no";
  const cigaretteStatus = buildBridgeStatus(
    cigarettes,
    cigaretteLimit,
    "over_limit",
    "under_limit",
  );
  const calorieStatus = buildBridgeStatus(
    caloriesIn,
    calorieTarget,
    "over_target",
    "under_target",
  ).replace("at_limit", "at_target");

  return [
    "# SHAPER Daily Bridge",
    "",
    "status: closed",
    `closing_date: ${closingDate}`,
    `next_tracking_date: ${nextTrackingDate}`,
    `closed_at: ${closedAt}`,
    `timezone: ${timezone}`,
    `boundary_hour: ${TRACKING_DAY_BOUNDARY_HOUR}`,
    "",
    "## Summary",
    `- cigarettes: ${cigarettes}`,
    `- cigarette_limit: ${cigaretteLimit}`,
    `- calories_in: ${caloriesIn}`,
    `- daily_calorie_target: ${calorieTarget}`,
    `- meal_count: ${mealCount}`,
    `- calories_out: ${caloriesOut}`,
    `- latest_weight_kg: ${latestWeightText}`,
    `- weight_logged_today: ${weightLoggedToday}`,
    "",
    "## Signals For C-LOPAI",
    `- cigarette_status: ${cigaretteStatus}`,
    `- calorie_status: ${calorieStatus}`,
    `- weight_status: ${weightEntry ? "logged" : "not_logged"}`,
    "",
    "## Canonical Files",
    `- daily_snapshot: workspace-shaper/data/daily/${closingDate}.json`,
    `- events: workspace-shaper/data/events/${closingDate}.jsonl`,
    "- today: workspace-shaper/data/today.json",
    "",
    "Not:",
    "- Bu bridge canonical data degildir.",
    "- C-LOPAI icin okunabilir ozet katmanidir.",
    "",
  ].join("\n");
}

function snapshotsEquivalent(leftSnapshot, rightSnapshot) {
  if (!leftSnapshot || !rightSnapshot) {
    return false;
  }

  return JSON.stringify({
    date: asText(leftSnapshot?.date),
    summary: leftSnapshot?.summary ?? null,
    meals: Array.isArray(leftSnapshot?.meals) ? leftSnapshot.meals : [],
    closed: leftSnapshot?.closed === true,
  }) ===
    JSON.stringify({
      date: asText(rightSnapshot?.date),
      summary: rightSnapshot?.summary ?? null,
      meals: Array.isArray(rightSnapshot?.meals) ? rightSnapshot.meals : [],
      closed: rightSnapshot?.closed === true,
    });
}

async function writeDailyBridge(paths, payload) {
  await fs.mkdir(paths.bridgeDir, { recursive: true });
  const bridgeText = buildDailyBridgeMarkdown(payload);
  await fs.writeFile(paths.bridgePath, bridgeText, "utf8");
}

async function hasDayClosedEvent(eventPath, closingDate) {
  const entries = await readJsonLinesIfExists(eventPath);
  return entries.some(
    (entry) =>
      asText(entry?.type) === "day_closed" &&
      asText(entry?.closingDate) === closingDate,
  );
}

async function closeTrackingDayCommand(config) {
  const now = new Date();
  const nowIso = now.toISOString();
  const trackingDate = trackingDateInTimezone(
    config.timezone,
    now,
    TRACKING_DAY_BOUNDARY_HOUR,
  );
  const defaultClosingDate = addDaysToIsoDate(trackingDate, -1);
  const paths = buildDataPaths(config.workspaceDir);

  await ensureDataDirs(paths.dataRoot);

  const profile = mergeProfileDefaults(await ensureProfile(paths.profilePath, nowIso));
  const today = await readJsonIfExists(paths.todayPath);
  const weight = await readJsonIfExists(paths.weightPath);
  const todayDate = asText(today?.date).trim();

  if (today && todayDate && !isIsoDateString(todayDate)) {
    return {
      handled: true,
      text: "SHAPER gunu kapatilamadi: veri durumu belirsiz. Manuel kontrol gerekli.",
    };
  }

  if (todayDate && todayDate > trackingDate) {
    return {
      handled: true,
      text: "SHAPER gunu kapatilamadi: veri durumu belirsiz. Manuel kontrol gerekli.",
    };
  }

  let closingDate = defaultClosingDate;

  if (todayDate && todayDate < trackingDate) {
    closingDate = todayDate;
  }

  const snapshotPath = path.join(paths.dailyDir, `${closingDate}.json`);
  const snapshotExists = await pathExists(snapshotPath);
  const existingSnapshot = snapshotExists ? await readJson(snapshotPath) : null;
  const snapshotAlreadyClosed = existingSnapshot?.closed === true;
  const eventPath = path.join(paths.eventsDir, `${closingDate}.jsonl`);
  const dayClosedAlreadyAppended = await hasDayClosedEvent(eventPath, closingDate);
  const nextTrackingDate = trackingDate;
  const todayMatchesClosingDate = todayDate === closingDate;
  const todayAlreadyNextTrackingDate = todayDate === nextTrackingDate;

  let snapshot = existingSnapshot;

  if (!snapshotAlreadyClosed) {
    if (!todayMatchesClosingDate || !today) {
      return {
        handled: true,
        text: "SHAPER gunu kapatilamadi: veri durumu belirsiz. Manuel kontrol gerekli.",
      };
    }

    snapshot = buildDailySnapshot(today, nowIso);
    await writeJsonAtomic(snapshotPath, snapshot);
  }

  if (!dayClosedAlreadyAppended) {
    await appendJsonLine(eventPath, {
      ts: nowIso,
      type: "day_closed",
      closingDate,
      nextTrackingDate,
      boundaryHour: TRACKING_DAY_BOUNDARY_HOUR,
    });
  }

  await writeDailyBridge(paths, {
    closingDate,
    nextTrackingDate,
    closedAt: nowIso,
    timezone: config.timezone,
    profile,
    snapshot,
    weight,
  });

  if (!todayAlreadyNextTrackingDate) {
    if (
      snapshotAlreadyClosed &&
      today &&
      todayMatchesClosingDate &&
      !snapshotsEquivalent(existingSnapshot, buildDailySnapshot(today, nowIso))
    ) {
      return {
        handled: true,
        text: "SHAPER gunu kapatilamadi: veri durumu belirsiz. Manuel kontrol gerekli.",
      };
    }

    if (today && todayDate && todayDate !== closingDate) {
      return {
        handled: true,
        text: "SHAPER gunu kapatilamadi: veri durumu belirsiz. Manuel kontrol gerekli.",
      };
    }

    const freshToday = buildTodayState(nextTrackingDate, nowIso);
    await writeJsonAtomic(paths.todayPath, freshToday);
  }

  if (snapshotAlreadyClosed) {
    return {
      handled: true,
      text: `SHAPER gunu zaten kapali: ${closingDate}. Bridge guncel.`,
    };
  }

  return {
    handled: true,
    text: `SHAPER gunu kapandi: ${closingDate}. Bridge guncellendi.`,
  };
}

async function loadDetailedReportSummary(config) {
  const paths = buildDataPaths(config.workspaceDir);
  const currentDate = trackingDateInTimezone(config.timezone);
  const profile = mergeProfileDefaults(await readJsonIfExists(paths.profilePath));
  const today = await readJsonIfExists(paths.todayPath);
  const weight = await readJsonIfExists(paths.weightPath);
  const dailyRecords = await readDailySummaries(paths.dailyDir);
  const { dayMap, todaySummary, todayDataDateMismatch } = buildDetailedDayMap(
    today,
    currentDate,
    dailyRecords,
  );
  const yesterdayDate = addDaysToIsoDate(currentDate, -1);
  const currentWeekStart = getWeekStartMonday(currentDate);
  const previousWeekStart = addDaysToIsoDate(currentWeekStart, -7);
  const previousWeekEnd = addDaysToIsoDate(currentWeekStart, -1);
  const last7Start = addDaysToIsoDate(currentDate, -6);
  const last14Start = addDaysToIsoDate(currentDate, -13);
  const currentWeek = buildAggregateSummary(dayMap, currentWeekStart, currentDate);
  const previousWeek = buildAggregateSummary(dayMap, previousWeekStart, previousWeekEnd);
  const last7Days = buildAggregateSummary(dayMap, last7Start, currentDate);
  const last14Days = buildAggregateSummary(dayMap, last14Start, currentDate);
  const yesterday = dayMap.get(yesterdayDate) || null;
  const missingDataDays = listIsoDates(last14Start, currentDate).filter(
    (date) => !dayMap.has(date),
  );
  const availableRecordCount = Array.from(dayMap.keys()).filter(
    (date) => isIsoDateString(date) && date <= currentDate,
  ).length;

  return {
    today: {
      date: currentDate,
      cigarettes: safeNumber(todaySummary.cigarettes, 0),
      cigaretteLimit: safeNumber(profile?.targets?.dailyCigaretteLimit, PROFILE_DEFAULTS.targets.dailyCigaretteLimit),
      caloriesIn: safeNumber(todaySummary.caloriesIn, 0),
      calorieTarget: safeNumber(profile?.targets?.dailyCalories, PROFILE_DEFAULTS.targets.dailyCalories),
      mealCount: safeNumber(todaySummary.mealCount, 0),
      mealsSummary: todaySummary.mealsSummary,
    },
    yesterday: yesterday
      ? {
          date: yesterday.date,
          cigarettes: safeNumber(yesterday.cigarettes, 0),
          caloriesIn: safeNumber(yesterday.caloriesIn, 0),
          mealCount: safeNumber(yesterday.mealCount, 0),
          mealsSummary: yesterday.mealsSummary,
        }
      : null,
    currentWeek,
    previousWeek,
    last7Days,
    last14Days,
    weight: buildWeightTrendSummary(weight),
    notes: {
      missingDataDays,
      dataLimited: availableRecordCount < 5,
      availableRecordCount,
      todayDataDateMismatch,
    },
  };
}

function formatPlainMetric(value, unit = "") {
  if (!Number.isFinite(value)) {
    return "veri yok";
  }

  const rounded = roundToOneDecimal(value);
  const base = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return unit ? `${base} ${unit}` : base;
}

function buildDetailedPeriodFallback(label, period) {
  if (!period || safeNumber(period.availableDayCount, 0) === 0) {
    return `${label}:\n- Veri yok`;
  }

  return [
    `${label}:`,
    `- Veri: ${period.availableDayCount} gun`,
    `- Sigara: ${period.totalCigarettes} toplam, ${formatPlainMetric(period.averageCigarettes)} ort/gun`,
    `- Kalori: ${period.totalCaloriesIn} toplam, ${formatPlainMetric(period.averageCaloriesIn, "kcal")} ort/gun`,
    `- Ogun: ${period.mealCount}`,
  ].join("\n");
}

function buildDetailedWeightFallback(weight) {
  if (!weight || safeNumber(weight.entryCount, 0) === 0 || weight.latestWeightKg === null) {
    return "Kilo:\n- Veri yok";
  }

  const lines = [
    "Kilo:",
    `- Son: ${formatWeightKg(weight.latestWeightKg)} kg`,
    `- Baslangic: ${formatWeightKg(weight.startWeightKg)} kg`,
    `- Degisim: ${formatSignedWeightDelta(weight.totalChangeKg)}`,
    `- Hedefe kalan: ${formatWeightKg(weight.remainingToTargetKg)} kg`,
  ];

  if (safeNumber(weight.entryCount, 0) <= 1) {
    lines.push("- Onceki olcum: yok");
  } else if (weight.changeFromPreviousKg !== null) {
    lines.push(`- Onceki olcume gore: ${formatSignedWeightDelta(weight.changeFromPreviousKg)}`);
  }

  if (Array.isArray(weight.dayByDayChange) && weight.dayByDayChange.length > 0) {
    const compactEntries = weight.dayByDayChange
      .map((entry) => {
        const changeText =
          entry.changeFromPreviousKg === null
            ? ""
            : ` (${formatSignedWeightDelta(entry.changeFromPreviousKg)})`;
        return `${entry.date} ${formatWeightKg(entry.weightKg)} kg${changeText}`;
      })
      .join(", ");
    lines.push(`- Gun gun: ${compactEntries}`);
  }

  return lines.join("\n");
}

function buildFallbackDetailedReportSummary(summary) {
  const todayMeals =
    Array.isArray(summary?.today?.mealsSummary) && summary.today.mealsSummary.length > 0
      ? summary.today.mealsSummary.join("; ")
      : "Henuz kayit yok";
  const yesterdayText = summary?.yesterday
    ? [
        "Dun:",
        `- Sigara: ${summary.yesterday.cigarettes}`,
        `- Kalori: ${summary.yesterday.caloriesIn} kcal`,
        `- Ogun: ${summary.yesterday.mealCount}`,
      ].join("\n")
    : "Dun:\n- Veri yok";
  const noteParts = [];

  if (summary?.notes?.dataLimited) {
    noteParts.push("Veri henuz sinirli");
  } else if (
    Array.isArray(summary?.notes?.missingDataDays) &&
    summary.notes.missingDataDays.length > 0
  ) {
    noteParts.push("Bazi gunlerde veri yok");
  } else if (summary?.notes?.todayDataDateMismatch) {
    noteParts.push(`today.json tarihi farkli: ${summary.notes.todayDataDateMismatch}`);
  }

  const notesText = noteParts.length > 0 ? `Not: ${noteParts[0]}.` : "";

  return [
    "Detayli rapor",
    "",
    "Bugun:",
    `- Sigara: ${summary.today.cigarettes}/${summary.today.cigaretteLimit} limit`,
    `- Kalori: ${summary.today.caloriesIn}/${summary.today.calorieTarget} kcal`,
    `- Ogun: ${summary.today.mealCount}`,
    `- Ozet: ${todayMeals}`,
    yesterdayText,
    buildDetailedPeriodFallback("Bu hafta", summary.currentWeek),
    buildDetailedPeriodFallback("Gecen hafta", summary.previousWeek),
    buildDetailedWeightFallback(summary.weight),
    "Yorum:",
    "- Ozet yalniz kayitli verilere gore hazirlandi.",
    notesText,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildFallbackReportSummary(profile, today) {
  const cigarettes = safeNumber(today?.cigarettes, 0);
  const dailyCigaretteLimit = safeNumber(
    profile?.targets?.dailyCigaretteLimit,
    PROFILE_DEFAULTS.targets.dailyCigaretteLimit,
  );
  const caloriesIn = safeNumber(today?.caloriesIn, 0);
  const dailyCalories = safeNumber(profile?.targets?.dailyCalories, PROFILE_DEFAULTS.targets.dailyCalories);
  const mealCount = Array.isArray(today?.meals) ? today.meals.length : 0;

  return [
    "Bugunku durum:",
    `- Sigara: ${cigarettes}/${dailyCigaretteLimit} limit`,
    `- Kalori: ${caloriesIn}/${dailyCalories} kcal`,
    `- Ogun: ${mealCount}`,
  ].join("\n");
}

async function runSmartReport(api, config, reportData) {
  if (typeof api?.runtime?.agent?.runEmbeddedAgent !== "function") {
    throw new Error("runEmbeddedAgent is unavailable");
  }

  const timeoutMs =
    typeof api?.runtime?.agent?.resolveAgentTimeoutMs === "function" && api?.config
      ? api.runtime.agent.resolveAgentTimeoutMs(api.config)
      : 30000;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "shaper-core-rapor-"));
  const sessionId = `shaper-core-rapor-${Date.now()}`;
  const sessionFile = path.join(tmpDir, "session.jsonl");

  try {
    const result = await api.runtime.agent.runEmbeddedAgent({
      sessionId,
      runId: randomUUID(),
      sessionFile,
      workspaceDir: config.workspaceDir,
      agentId: config.agentId,
      config: api.config,
      prompt: buildReportPrompt(reportData),
      timeoutMs,
      trigger: "user",
      modelRun: true,
      disableTools: true,
      disableMessageTool: true,
      bootstrapContextMode: "lightweight",
      provider: MEAL_PARSE_PROVIDER,
      model: MEAL_PARSE_MODEL,
    });
    return normalizeAssistantReportText(collectEmbeddedResultText(result));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function runDetailedSmartReport(api, config, summary) {
  if (typeof api?.runtime?.agent?.runEmbeddedAgent !== "function") {
    throw new Error("runEmbeddedAgent is unavailable");
  }

  const timeoutMs =
    typeof api?.runtime?.agent?.resolveAgentTimeoutMs === "function" && api?.config
      ? api.runtime.agent.resolveAgentTimeoutMs(api.config)
      : 30000;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "shaper-core-drapor-"));
  const sessionId = `shaper-core-drapor-${Date.now()}`;
  const sessionFile = path.join(tmpDir, "session.jsonl");

  try {
    const result = await api.runtime.agent.runEmbeddedAgent({
      sessionId,
      runId: randomUUID(),
      sessionFile,
      workspaceDir: config.workspaceDir,
      agentId: config.agentId,
      config: api.config,
      prompt: buildDetailedReportPrompt(summary),
      timeoutMs,
      trigger: "user",
      modelRun: true,
      disableTools: true,
      disableMessageTool: true,
      bootstrapContextMode: "lightweight",
      provider: "google",
      model: "gemini-2.5-flash-lite",
    });
    return normalizeAssistantReportText(collectEmbeddedResultText(result));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function runIsolatedMealParse(api, config, text) {
  if (typeof api?.runtime?.agent?.runEmbeddedAgent !== "function") {
    throw new Error("runEmbeddedAgent is unavailable");
  }

  const timeoutMs =
    typeof api?.runtime?.agent?.resolveAgentTimeoutMs === "function" && api?.config
      ? api.runtime.agent.resolveAgentTimeoutMs(api.config)
      : 30000;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "shaper-core-meal-"));
  const sessionId = `shaper-core-meal-${Date.now()}`;
  const sessionFile = path.join(tmpDir, "session.jsonl");

  try {
    const result = await api.runtime.agent.runEmbeddedAgent({
      sessionId,
      runId: randomUUID(),
      sessionFile,
      workspaceDir: config.workspaceDir,
      agentId: config.agentId,
      config: api.config,
      prompt: buildMealParsePrompt(text),
      timeoutMs,
      trigger: "user",
      modelRun: true,
      disableTools: true,
      disableMessageTool: true,
      silentExpected: true,
      bootstrapContextMode: "lightweight",
      provider: MEAL_PARSE_PROVIDER,
      model: MEAL_PARSE_MODEL,
    });
    const responseText = collectEmbeddedResultText(result);

    if (!responseText) {
      throw new Error("Meal parse returned empty output");
    }

    return parseJsonObjectLenient(responseText);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function runNutritionQuestionAnswer(api, config, text, context) {
  if (typeof api?.runtime?.agent?.runEmbeddedAgent !== "function") {
    throw new Error("runEmbeddedAgent is unavailable");
  }

  const timeoutMs =
    typeof api?.runtime?.agent?.resolveAgentTimeoutMs === "function" && api?.config
      ? api.runtime.agent.resolveAgentTimeoutMs(api.config)
      : 30000;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "shaper-core-nutrition-"));
  const sessionId = `shaper-core-nutrition-${Date.now()}`;
  const sessionFile = path.join(tmpDir, "session.jsonl");

  try {
    const result = await api.runtime.agent.runEmbeddedAgent({
      sessionId,
      runId: randomUUID(),
      sessionFile,
      workspaceDir: config.workspaceDir,
      agentId: config.agentId,
      config: api.config,
      prompt: buildNutritionEstimatePrompt(text, context),
      timeoutMs,
      trigger: "user",
      modelRun: true,
      disableTools: true,
      disableMessageTool: true,
      silentExpected: true,
      bootstrapContextMode: "lightweight",
      provider: MEAL_PARSE_PROVIDER,
      model: MEAL_PARSE_MODEL,
    });
    const responseText = collectEmbeddedResultText(result);

    if (!responseText) {
      throw new Error("Nutrition estimate returned empty output");
    }

    return parseJsonObjectLenient(responseText);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function commitMeal(config, text, meal) {
  const nowIso = currentIsoTimestamp();
  const { paths, today: currentToday } = await ensureCurrentState(config, nowIso);
  const mealId = `meal-${nowIso.replace(/\D/g, "")}`;
  const mealRecord = {
    id: mealId,
    ts: nowIso,
    mealType: meal.mealType,
    sourceText: text,
    items: meal.items,
    totalCalories: meal.totalCalories,
    confidence: meal.confidence,
  };
  const meals = Array.isArray(currentToday?.meals) ? currentToday.meals : [];
  const caloriesIn = safeNumber(currentToday?.caloriesIn, 0) + meal.totalCalories;
  const today = {
    ...currentToday,
    meals: [...meals, mealRecord],
    caloriesIn,
    updatedAt: nowIso,
  };

  await writeJsonAtomic(paths.todayPath, today);

  const eventPath = path.join(paths.eventsDir, `${today.date}.jsonl`);
  await appendJsonLine(eventPath, {
    ts: nowIso,
    type: "meal_logged",
    mealId,
    mealType: meal.mealType,
    calories: meal.totalCalories,
    confidence: meal.confidence,
  });

  return `Ogun kaydedildi. ~${meal.totalCalories} kcal. Bugun toplam: ${today.caloriesIn}.`;
}

async function handleMealCandidate(api, config, text) {
  const parsed = await runIsolatedMealParse(api, config, text);
  const mealResult = validateMealParse(parsed, text);

  if (!mealResult || mealResult.status === "not_meal") {
    return { handled: false };
  }

  if (mealResult.status === "needs_clarification") {
    return {
      handled: true,
      text: mealResult.text || UNCLEAR_MEAL_TEXT,
    };
  }

  const nutritionReference = await loadNutritionReference(config, api);
  const referenceAwareMeal = applyReferenceEstimatesToEntry(
    mealResult.meal,
    nutritionReference,
    text,
  );
  const saneMeal = applyCalorieSanityChecks(referenceAwareMeal, text);

  return {
    handled: true,
    text: await commitMeal(config, text, saneMeal),
  };
}

async function handleNutritionQuestion(api, config, text) {
  const nowIso = currentIsoTimestamp();
  const { today } = await ensureCurrentState(config, nowIso);
  const recentMeals = buildRecentMealContext(today);
  const fallbackText = buildDeterministicNutritionFallback(text, recentMeals);
  const nutritionReference = await loadNutritionReference(config, api);

  const directReferenceEstimate = buildReferenceOnlyNutritionEstimate(text, nutritionReference);
  if (directReferenceEstimate) {
    return {
      handled: true,
      text: renderNutritionEstimateAnswer(directReferenceEstimate, text),
    };
  }

  try {
    const rawEstimate = await runNutritionQuestionAnswer(api, config, text, recentMeals);
    const estimate = parseNutritionEstimateResult(rawEstimate);

    if (estimate) {
      const referenceAwareEstimate = applyReferenceEstimatesToEntry(
        estimate,
        nutritionReference,
        text,
      );
      return {
        handled: true,
        text: renderNutritionEstimateAnswer(referenceAwareEstimate, text),
      };
    }
  } catch {
    api.logger?.warn?.("shaper-core: nutrition question failed");
  }

  return {
    handled: true,
    text: fallbackText,
  };
}

async function buildSmartReportReply(api, config) {
  const { profile, today } = await loadReportState(config);
  const fallbackText = buildFallbackReportSummary(profile, today);
  const reportData = buildReportData(profile, today);
  const llmText = await runSmartReport(api, config, reportData);

  return isUsableReportText(llmText) ? normalizeAssistantReportText(llmText) : fallbackText;
}

async function buildDetailedReportReply(api, config) {
  const summary = await loadDetailedReportSummary(config);

  try {
    const llmText = await runDetailedSmartReport(api, config, summary);

    if (isUsableReportText(llmText)) {
      return normalizeAssistantReportText(llmText);
    }
  } catch {
    api.logger?.warn?.("shaper-core: detailed report llm failed");
  }

  return buildFallbackDetailedReportSummary(summary);
}

async function logWeightCommand(config, text) {
  const nowIso = currentIsoTimestamp();
  const todayDate = trackingDateInTimezone(config.timezone);
  const parsed = analyzeWeightInput(text);

  if (!parsed.handled) {
    return { handled: false };
  }

  if (!parsed.valid) {
    return {
      handled: true,
      text: WEIGHT_INVALID_TEXT,
    };
  }

  const { paths, weight: currentWeight } = await ensureWeightState(config, nowIso);
  const entries = Array.isArray(currentWeight?.entries) ? [...currentWeight.entries] : [];
  const nextEntry = {
    date: todayDate,
    weightKg: parsed.weightKg,
    sourceText: text,
    ts: nowIso,
  };
  const existingIndex = entries.findIndex((entry) => asText(entry?.date) === todayDate);

  if (existingIndex >= 0) {
    entries[existingIndex] = nextEntry;
  } else {
    entries.push(nextEntry);
  }

  entries.sort((left, right) => asText(left?.date).localeCompare(asText(right?.date)));

  const weight = {
    unit: "kg",
    startWeightKg: safeNumber(currentWeight?.startWeightKg, PROFILE_DEFAULTS.body.currentWeightKg),
    targetWeightKg: safeNumber(currentWeight?.targetWeightKg, PROFILE_DEFAULTS.body.targetWeightKg),
    entries,
    updatedAt: nowIso,
  };

  await writeJsonAtomic(paths.weightPath, weight);

  const eventPath = path.join(paths.eventsDir, `${todayDate}.jsonl`);
  await appendJsonLine(eventPath, {
    ts: nowIso,
    type: "weight_logged",
    weightKg: parsed.weightKg,
  });

  return {
    handled: true,
    text: buildWeightReply(weight, parsed.weightKg),
  };
}

async function logCigaretteCommand(config) {
  const nowIso = currentIsoTimestamp();
  const { paths, profile, today: currentToday } = await ensureCurrentState(
    config,
    nowIso,
  );
  const today = {
    ...currentToday,
    cigarettes: safeNumber(currentToday?.cigarettes, 0) + 1,
    updatedAt: nowIso,
  };

  await writeJsonAtomic(paths.todayPath, today);

  const eventPath = path.join(paths.eventsDir, `${today.date}.jsonl`);
  await appendJsonLine(eventPath, {
    ts: nowIso,
    type: "cigarette_logged",
    countAfter: today.cigarettes,
  });

  const dailyLimit = safeNumber(profile?.targets?.dailyCigaretteLimit, PROFILE_DEFAULTS.targets.dailyCigaretteLimit);
  return `Bugun ${today.cigarettes}. Limit: ${dailyLimit}. Devam.`;
}

export default definePluginEntry({
  id: "shaper-core",
  name: "SHAPER Core",
  description: "Deterministic cigarette commands and smart meal logging for SHAPER.",
  register(api) {
    api.on("before_dispatch", async (event, ctx) => {
      const config = resolvePluginConfig(api);

      if (!config) {
        api.logger?.warn?.("shaper-core: missing required plugin config");
        return { handled: false };
      }

      const channel = asText(ctx?.channelId ?? event?.channel).trim();
      const accountId = asText(ctx?.accountId ?? event?.accountId).trim();

      if (channel !== "telegram") {
        return { handled: false };
      }

      if (!accountId || accountId !== config.telegramAccountId) {
        return { handled: false };
      }

      if (event?.isGroup === true) {
        return { handled: false };
      }

      const rawText = event?.bodyForAgent ?? event?.body ?? event?.content;
      const text = asText(rawText).trim();
      const normalizedText = normalizeTurkishAscii(text).replace(/\s+/g, " ").trim();

      if (
        text === CLOSE_DAY_COMMAND ||
        CLOSE_DAY_NORMALIZED_COMMANDS.has(normalizedText)
      ) {
        try {
          return await closeTrackingDayCommand(config);
        } catch {
          api.logger?.warn?.("shaper-core: close day command failed");
          return {
            handled: true,
            text: "SHAPER gunu kapatilamadi: veri durumu belirsiz. Manuel kontrol gerekli.",
          };
        }
      }

      if (CIGARETTE_COMMANDS.has(text)) {
        try {
          const replyText = await logCigaretteCommand(config);
          return {
            handled: true,
            text: replyText,
          };
        } catch {
          api.logger?.warn?.("shaper-core: cigarette command failed");
          return {
            handled: true,
            text: WRITE_ERROR_TEXT,
          };
        }
      }

      try {
        const weightResult = await logWeightCommand(config, text);

        if (weightResult.handled) {
          return weightResult;
        }
      } catch {
        api.logger?.warn?.("shaper-core: weight command failed");
        return {
          handled: true,
          text: WRITE_ERROR_TEXT,
        };
      }

      if (text === REPORT_COMMAND) {
        try {
          const replyText = await buildSmartReportReply(api, config);
          return {
            handled: true,
            text: replyText,
          };
        } catch {
          api.logger?.warn?.("shaper-core: report command failed");

          try {
            const { profile, today } = await loadReportState(config);
            return {
              handled: true,
              text: buildFallbackReportSummary(profile, today),
            };
          } catch {
            api.logger?.warn?.(
              "shaper-core: report fallback failed",
            );
            return {
              handled: true,
              text: WRITE_ERROR_TEXT,
            };
          }
        }
      }

      if (DETAILED_REPORT_COMMANDS.has(normalizedText)) {
        try {
          const replyText = await buildDetailedReportReply(api, config);
          return {
            handled: true,
            text: replyText,
          };
        } catch {
          api.logger?.warn?.("shaper-core: detailed report command failed");
          return {
            handled: true,
            text: WRITE_ERROR_TEXT,
          };
        }
      }

      if (isNutritionQuestionText(text)) {
        try {
          return await handleNutritionQuestion(api, config, text);
        } catch {
          api.logger?.warn?.("shaper-core: nutrition question flow failed");
          return {
            handled: true,
            text: buildDeterministicNutritionFallback(text, []),
          };
        }
      }

      if (!isMealCandidateText(text)) {
        return { handled: false };
      }

      try {
        const mealResult = await handleMealCandidate(api, config, text);

        if (!mealResult.handled) {
          return { handled: false };
        }

        return mealResult;
      } catch {
        api.logger?.warn?.("shaper-core: meal handling failed");
        return {
          handled: true,
          text: WRITE_ERROR_TEXT,
        };
      }
    });
  },
});
