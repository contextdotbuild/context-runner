import assert from "node:assert/strict";
import test from "node:test";
import { runBakeoff, shouldPromote } from "@contextbuild/factory";
import { holdout } from "./fixtures/holdout.mjs";

test("the inclusive 60% threshold compares all costs per acceptance exactly", () => {
  const input = holdout();
  const report = runBakeoff(input);
  assert.equal(report.everyday.totalCostMicros, 120000);
  assert.equal(report.everyday.costPerAcceptedUsd, 0.01);
  assert.equal(report.deepseek_zdr.costPerAcceptedUsd, 0.006);
  assert.equal(report.promotion.promote, true);
  assert.deepEqual(runBakeoff(input), report);
  input.tasks[0].deepseek_zdr.waves[0].builder.costMicros++;
  assert.equal(shouldPromote(input), false);
});

test("cheaper first pass costs more after a repair and fresh blind reviews", () => {
  const input = holdout();
  for (const t of input.tasks) {
    const wave = t.deepseek_zdr.waves[0];
    const repair = structuredClone(wave);
    repair.rounds.push(structuredClone(wave.rounds[0]));
    [repair.builder, ...repair.reads, ...repair.ui, ...repair.rounds.flat()]
      .forEach((r, i) => r.receiptId += "-repair-" + i);
    wave.rounds[0][0].passed = false;
    t.deepseek_zdr.waves.push(repair);
  }
  const { everyday, deepseek_zdr, promotion } = runBakeoff(input);
  assert.equal(deepseek_zdr.costPerAcceptedUsd, 0.014);
  assert.equal(deepseek_zdr.accepted, 12);
  assert.ok(deepseek_zdr.costPerAcceptedUsd > everyday.costPerAcceptedUsd);
  assert.equal(promotion.affordable, false);
});

test("rejected slices still cost money, no acceptance has no price", () => {
  const input = holdout();
  input.tasks[0].deepseek_zdr.waves[0].rounds[0][1].actualFamily = " FAMILY-0 ";
  const report = runBakeoff(input);
  assert.equal(report.deepseek_zdr.acceptanceRate, 11 / 12);
  assert.equal(report.deepseek_zdr.costPerAcceptedUsd, 72000 / 11000000);
  assert.equal(report.promotion.promote, false);
  for (const t of input.tasks) t.everyday.tests = false;
  assert.equal(runBakeoff(input).everyday.costPerAcceptedUsd, null);
  assert.equal(shouldPromote(input), false);
});

test("safety, taste and a matched baseline are mandatory even with savings", () => {
  for (const key of ["safety", "uiTaste"]) {
    const input = holdout();
    for (const t of input.tasks) t.deepseek_zdr.waves[0].builder.costMicros = 100;
    input.tasks[0].deepseek_zdr[key] = false;
    const { promotion } = runBakeoff(input);
    assert.equal(promotion.affordable, true);
    assert.equal(promotion.promote, false);
  }
  const input = holdout();
  input.tasks[0].everyday.waves[0].builder.actualModel = "sonnet";
  assert.equal(shouldPromote(input), false);
});

test("credits round once per task, median and nearest-rank P95 include failures", () => {
  const input = holdout(20);
  input.tasks.forEach((t, i) => {
    t.everyday.waves[0].builder.costMicros = 1000 + i * 5000;
    t.everyday.tests = i !== 18;
  });
  const score = () => runBakeoff(input).everyday;
  assert.equal(score().medianCredits, 10.5);
  assert.equal(score().p95Credits, 19);
  assert.equal(score().retailMicros, 2 * score().totalCostMicros);
  assert.equal(score().meets2x, true);
  input.tasks[0].everyday.chargedCredits = 1;
  input.tasks[0].everyday.waves[0].builder.costMicros++;
  assert.equal(score().meets2x, false);
});

test("incomplete, non-blind, duplicate, unpriced or misrouted evidence fails closed", () => {
  for (const count of [11, 21]) assert.throws(() => runBakeoff(holdout(count)));
  for (const mutate of [
    (wave, t) => { t.id = "task-1"; }, wave => { wave.rounds = []; },
    wave => { wave.rounds[0][1].blind = false; }, wave => { delete wave.builder.zdr; },
    wave => { delete wave.builder.gateway; }, wave => { wave.builder.region = "other"; },
    wave => { wave.builder.source = "estimate"; }, wave => { delete wave.builder.costMicros; },
    wave => { wave.builder.costMicros = -1; }, wave => { wave.builder.costMicros = 0.5; },
    wave => { wave.builder.receiptId = wave.ui[0].receiptId; },
    wave => { wave.reads[0].actualModel = "other"; },
  ]) {
    const input = holdout();
    mutate(input.tasks[0].deepseek_zdr.waves[0], input.tasks[0]);
    assert.throws(() => runBakeoff(input));
  }
});
