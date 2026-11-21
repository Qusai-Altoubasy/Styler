/**
 * A monthly cost budget of 10 USD (the target is about 7), with an email when the
 * actual spend passes it and when the month's forecast does. Budgets are free.
 *
 * The account is shared with other projects, so the budget counts only costs tagged
 * project=styler. AWS uses a tag for costs only once it is activated as a cost
 * allocation tag (a manual step, see infrastructure/README.md); until then the
 * budget sees nothing. Costs that carry no tag (tax, some data transfer) are left out.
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
        // "user:" marks a tag we set (not one AWS sets); "$" separates key and value.
        costFilters: { TagKeyValue: [`user:${PROJECT_TAG.key}$${PROJECT_TAG.value}`] },
      },
      notificationsWithSubscribers: [alert("ACTUAL"), alert("FORECASTED")],
      // Tags the budget itself (Budgets take them here, not through the usual Tags).
      // It does not choose what the budget counts: costFilters above does.
      resourceTags: [{ key: PROJECT_TAG.key, value: PROJECT_TAG.value }],
    });
  }
}
