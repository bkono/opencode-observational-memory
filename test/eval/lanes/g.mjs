import { needsProduct } from "./blocked.mjs";

export default function runFailover() {
  return needsProduct("attachProductionContext model tracing", "status RPC lastFallback");
}
