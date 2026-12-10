import {expect, test} from "vitest";
import {GroovyBudget} from "../../src/ts/services/groovy-budget";

test("consumes characters until the limit and never goes over", () => {
  const budget = new GroovyBudget(10);
  expect(budget.remaining).toBe(10);
  expect(budget.tryConsume(4)).toBe(true);
  expect(budget.tryConsume(6)).toBe(true);
  expect(budget.used).toBe(10);
  expect(budget.remaining).toBe(0);
  expect(budget.tryConsume(1)).toBe(false);
  expect(budget.used).toBe(10);
});

test("a refused consumption adds nothing, so a smaller one still fits", () => {
  const budget = new GroovyBudget(10);
  budget.tryConsume(8);
  expect(budget.tryConsume(5)).toBe(false);
  expect(budget.used).toBe(8);
  expect(budget.tryConsume(2)).toBe(true);
});

test("zero characters always fit, even in an empty budget", () => {
  expect(new GroovyBudget(0).tryConsume(0)).toBe(true);
  expect(new GroovyBudget(0).tryConsume(1)).toBe(false);
});
