import { HttpDecisionProvider } from "../../../approvals/http-decisions.js";
import type { DecisionModelDescriptor } from "../../../approvals/model-descriptor.js";

export const typesafeDecisionModel: DecisionModelDescriptor = {
  create: (options) => new HttpDecisionProvider("typesafe", options),
  deploymentApiKey: (env) => env.TYPESAFE_API_KEY?.trim() || undefined,
  provider: "typesafe",
  id: "jev-1.14",
  aliases: ["jev-latest"],
  calibration: { confidenceScale: "linear", minPassProbability: 0.75 },
};
