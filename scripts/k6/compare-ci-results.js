#!/usr/bin/env node
'use strict';

const fs = require('fs');

function metricValues(summary, metricName, scenario) {
  const metrics = summary.metrics ?? {};
  const scenarioTag = `scenario:${scenario}`;
  const matchesScenario = (name) => {
    if (!name.startsWith(`${metricName}{`) || !name.endsWith('}')) return false;
    const tags = name
      .slice(metricName.length + 1, -1)
      .split(',')
      .map((tag) => tag.trim());
    return tags.includes(scenarioTag);
  };
  const taggedName = Object.keys(metrics).find(matchesScenario);
  const metric = taggedName ? metrics[taggedName] : undefined;
  if (!metric?.values) {
    throw new Error(`Missing ${metricName} metric for scenario "${scenario}"`);
  }
  return metric.values;
}

function finiteMetricValue(values, key, metricName, scenario) {
  const value = Number(values[key]);
  if (!Number.isFinite(value)) {
    throw new Error(`Missing or invalid ${key} in ${metricName} metric for scenario "${scenario}"`);
  }
  return value;
}

function compareResults(baseline, candidate, budgets) {
  const failures = [];

  for (const [scenario, scenarioBudget] of Object.entries(budgets.scenarios)) {
    const baselineP95 = finiteMetricValue(
      metricValues(baseline, 'http_req_duration', scenario),
      'p(95)',
      'http_req_duration',
      scenario,
    );
    const candidateP95 = finiteMetricValue(
      metricValues(candidate, 'http_req_duration', scenario),
      'p(95)',
      'http_req_duration',
      scenario,
    );
    const baselineErrorRate = finiteMetricValue(
      metricValues(baseline, 'http_req_failed', scenario),
      'rate',
      'http_req_failed',
      scenario,
    );
    const candidateErrorRate = finiteMetricValue(
      metricValues(candidate, 'http_req_failed', scenario),
      'rate',
      'http_req_failed',
      scenario,
    );
    const p95Percent = scenarioBudget.maxP95RegressionPercent ?? budgets.maxP95RegressionPercent;
    const p95Ms = scenarioBudget.maxP95RegressionMs ?? budgets.maxP95RegressionMs;
    const errorIncrease = scenarioBudget.maxErrorRateIncrease ?? budgets.maxErrorRateIncrease;
    const baselineErrorLimit = scenarioBudget.maxBaselineErrorRate ?? budgets.maxBaselineErrorRate;
    const p95Limit = Math.max(baselineP95 * (1 + p95Percent / 100), baselineP95 + p95Ms);

    console.log(
      `${scenario}: p95 ${baselineP95.toFixed(1)}ms -> ${candidateP95.toFixed(1)}ms ` +
        `(budget ${p95Limit.toFixed(1)}ms); errors ${(baselineErrorRate * 100).toFixed(2)}% -> ` +
        `${(candidateErrorRate * 100).toFixed(2)}% ` +
        `(budget ${((baselineErrorRate + errorIncrease) * 100).toFixed(2)}%)`,
    );

    if (candidateP95 > p95Limit) {
      failures.push(
        `${scenario} p95 exceeds its relative budget (${candidateP95}ms > ${p95Limit}ms)`,
      );
    }
    if (baselineErrorRate > baselineErrorLimit) {
      failures.push(
        `${scenario} main baseline error rate is already above budget ` +
          `(${baselineErrorRate} > ${baselineErrorLimit})`,
      );
    }
    if (candidateErrorRate > baselineErrorRate + errorIncrease) {
      failures.push(
        `${scenario} error-rate regression exceeds budget ` +
          `(${candidateErrorRate} > ${baselineErrorRate + errorIncrease})`,
      );
    }

    if (scenarioBudget.errorCounter) {
      const baselineErrors = finiteMetricValue(
        metricValues(baseline, scenarioBudget.errorCounter, scenario),
        'count',
        scenarioBudget.errorCounter,
        scenario,
      );
      const candidateErrors = finiteMetricValue(
        metricValues(candidate, scenarioBudget.errorCounter, scenario),
        'count',
        scenarioBudget.errorCounter,
        scenario,
      );
      if (
        baselineErrors > budgets.maxScenarioErrors ||
        candidateErrors > budgets.maxScenarioErrors
      ) {
        failures.push(
          `${scenario} scenario check errors exceed budget ` +
            `(main ${baselineErrors}, candidate ${candidateErrors}, max ${budgets.maxScenarioErrors})`,
        );
      }
    }

    if (scenarioBudget.requiredCounter) {
      const baselineRequiredCount = finiteMetricValue(
        metricValues(baseline, scenarioBudget.requiredCounter, scenario),
        'count',
        scenarioBudget.requiredCounter,
        scenario,
      );
      const candidateRequiredCount = finiteMetricValue(
        metricValues(candidate, scenarioBudget.requiredCounter, scenario),
        'count',
        scenarioBudget.requiredCounter,
        scenario,
      );
      if (baselineRequiredCount <= 0 || candidateRequiredCount <= 0) {
        failures.push(
          `${scenario} did not record ${scenarioBudget.requiredCounter} ` +
            `(main ${baselineRequiredCount}, candidate ${candidateRequiredCount})`,
        );
      }
    }

    if (scenarioBudget.requiredCounters) {
      for (const counter of scenarioBudget.requiredCounters) {
        const baselineCount = finiteMetricValue(
          metricValues(baseline, counter, scenario),
          'count',
          counter,
          scenario,
        );
        const candidateCount = finiteMetricValue(
          metricValues(candidate, counter, scenario),
          'count',
          counter,
          scenario,
        );
        if (baselineCount <= 0 || candidateCount <= 0) {
          failures.push(
            `${scenario} did not record ${counter} ` +
              `(main ${baselineCount}, candidate ${candidateCount})`,
          );
        }
      }
    }

    if (scenarioBudget.maxP99RegressionPercent !== undefined) {
      const baselineP99 = finiteMetricValue(
        metricValues(baseline, 'http_req_duration', scenario),
        'p(99)',
        'http_req_duration',
        scenario,
      );
      const candidateP99 = finiteMetricValue(
        metricValues(candidate, 'http_req_duration', scenario),
        'p(99)',
        'http_req_duration',
        scenario,
      );
      const p99Percent =
        scenarioBudget.maxP99RegressionPercent ?? budgets.maxP99RegressionPercent;
      const p99Ms = scenarioBudget.maxP99RegressionMs ?? budgets.maxP99RegressionMs ?? 0;
      const p99Limit = Math.max(baselineP99 * (1 + p99Percent / 100), baselineP99 + p99Ms);
      console.log(
        `${scenario}: p99 ${baselineP99.toFixed(1)}ms -> ${candidateP99.toFixed(1)}ms ` +
          `(budget ${p99Limit.toFixed(1)}ms)`,
      );
      if (candidateP99 > p99Limit) {
        failures.push(
          `${scenario} p99 exceeds its relative budget (${candidateP99}ms > ${p99Limit}ms)`,
        );
      }
    }
  }

  return failures;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

if (require.main === module) {
  const [baselinePath, candidatePath, budgetsPath] = process.argv.slice(2);
  if (!baselinePath || !candidatePath || !budgetsPath) {
    console.error(
      'Usage: compare-ci-results.js <main-summary.json> <candidate-summary.json> <budgets.json>',
    );
    process.exit(2);
  }
  try {
    const failures = compareResults(
      readJson(baselinePath),
      readJson(candidatePath),
      readJson(budgetsPath),
    );
    if (failures.length > 0) {
      console.error('\nK6 performance regression budget failed:');
      for (const failure of failures) console.error(`- ${failure}`);
      process.exitCode = 1;
    } else {
      console.log('\nAll scenario latency and error-rate budgets passed.');
    }
  } catch (err) {
    console.error(
      `Unable to compare k6 summaries: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
  }
}

module.exports = { compareResults };
