# Choosing screens for the monthly review

Some hosts show a screen (an MCP App) with a tool's result. The screen is chosen by the tool, so pick the tool for the screen you want. Hosts without screens show the text answer, which has the same numbers.

| You want to show | Call | Screen |
| --- | --- | --- |
| The trend: this month next to last month | `get_sales_summary` with `by: "month"` | Sales chart, bars by month, with the threshold line |
| Biggest customers or products | `get_sales_summary` with `by: "customer"` or `by: "product"` | Sales chart, bars by customer or product |
| The orders behind a number | `list_orders` with the same `from`, `to` and a `customer` or `product` filter | Orders table, with Load more |

Tips:

- Show at most two screens in one review: the month chart, and one ranking. The user can switch the chart between month, product and customer with its own buttons.
- Don't open the order form (`open_order_form`) during a review. It is for entering a new order.
- After a screen is shown, write the review in the chat as well: a screen is not a summary.
