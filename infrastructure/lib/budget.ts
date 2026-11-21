/**
 * A monthly cost budget of 10 USD (the target is about 7), with an email when the
 * actual spend passes it and when the month's forecast does. Budgets are free.
 */

import * as budgets from "aws-cdk-lib/aws-budgets";
import { Construct } from "constructs";
import { PROJECT_TAG, type StylerConfig } from "./config.ts";

const MONTHLY_BUDGET_USD = 10;

export interface BudgetProps {
  config: StylerConfig;
}

export class Budget extends Construct {
  constructor(scope: Construct, id: string, props: BudgetProps) {
    super(scope, id);

    const subscribers = [{ subscriptionType: "EMAIL", address: props.config.alertEmail }];
    const alert = (notificationType: "ACTUAL" | "FORECASTED") => ({
      notification: {
        notificationType,
        comparisonOperator: "GREATER_THAN",
        threshold: 100,
        thresholdType: "PERCENTAGE",
      },
      subscribers,
    });

    new budgets.CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetName: "styler-monthly",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: MONTHLY_BUDGET_USD, unit: "USD" },
      },
      notificationsWithSubscribers: [alert("ACTUAL"), alert("FORECASTED")],
      // Budgets take tags through their own property, not the usual Tags.
      resourceTags: [{ key: PROJECT_TAG.key, value: PROJECT_TAG.value }],
    });
  }
}
