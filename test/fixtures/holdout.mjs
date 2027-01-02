import { mixes } from "@contextbuild/factory/bakeoff";

export function holdout(length = 12) {
  let serial = 0;
  function receipt(actualModel, costMicros) {
    return { receiptId: "fixture-" + ++serial, source: "provider", actualModel, costMicros };
  }
  function sample(mix, cost) {
    const { review, code, ui, read } = mixes[mix];
    const builder = receipt(code[0], cost);
    if (mix === "deepseek_zdr") Object.assign(builder, { gateway: "vercel_ai_gateway", region: "us", zdr: true });
    return {
      expectations: true, build: true, typecheck: true, renders: 1, tests: true, safety: true, uiTaste: true,
      waves: [{ builder, reads: [receipt(read, 500)], ui: [receipt(ui, 1500)],
        rounds: [review.map((model, i) => ({
          ...receipt(model, 1000), actualFamily: "family-" + i, passed: true, blind: true,
        }))] }],
    };
  }
  return { tasks: Array.from({ length }, (_, index) => ({
    id: "task-" + index, frontier: sample("frontier", 11000),
    everyday: sample("everyday", 6000), deepseek_zdr: sample("deepseek_zdr", 2000),
  })) };
}
