import { normalizeTurkishAscii } from "../shaper-core/index.js";

export const EXAMPLES = {
  soupMeal: "100 g ornek corbasi yedim",
  crackerMeal: "2 adet deneme krakeri yedim",
  unclearMeal: "yemek yedim",
  soupQuestion: "1 porsiyon ornek corbasi kac kalori?",
  crackerQuestion: "2 adet deneme krakeri kac kalori?",
};

const soup = {
  name: "ornek corbasi",
  quantityText: "100 g",
  quantityValue: 100,
  quantityUnit: "gram",
  estimatedCalories: 180,
  confidence: "high",
};

const crackers = {
  name: "deneme krakeri",
  quantityText: "2 adet",
  quantityValue: 2,
  quantityUnit: "adet",
  caloriesPerUnit: 32,
  calculationBasis: "per_unit",
  estimatedCalories: 300,
  confidence: "high",
  calculationNote: "Kurgusal porsiyon hesabi.",
};

const knownMeals = new Map([
  [EXAMPLES.soupMeal, soup],
  [EXAMPLES.crackerMeal, crackers],
]);

function normalize(text) {
  return normalizeTurkishAscii(text).replace(/\s+/g, " ").trim();
}

export const fixtureModel = {
  parseMeal(text) {
    const command = normalize(text);
    const item = knownMeals.get(command);
    if (item) {
      return {
        intent: "meal_log",
        mealType: "unknown",
        items: [{ ...item }],
        totalCalories: item.estimatedCalories,
        confidence: item.confidence,
      };
    }

    if (/\b(?:yedim|ictim|yiyorum|iciyorum)\b|^(?:yemek|ogun):/.test(command)) {
      return {
        intent: "needs_clarification",
        clarificationQuestion: "Ne yedin ve ne kadar? Yerel ornek icin yiyecek, miktar ve birim yaz.",
      };
    }
    return { intent: "not_meal" };
  },

  estimateNutrition(text) {
    if (normalize(text) !== EXAMPLES.crackerQuestion) {
      return null;
    }
    return {
      intent: "nutrition_answer",
      questionType: "calorie_estimate",
      items: [{ ...crackers }],
      totalCalories: crackers.estimatedCalories,
      confidence: crackers.confidence,
    };
  },
};
