import { needsProduct } from "./blocked.mjs";

export default function runLongTask() {
  return needsProduct("attachProductionContext wrapper", "OM compaction checkpoints");
}
