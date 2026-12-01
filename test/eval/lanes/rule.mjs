import { needsProduct } from "./blocked.mjs";

export default function runRuleProbe() {
  return needsProduct("attachProductionContext wrapper with a per-session OM-off gate");
}
