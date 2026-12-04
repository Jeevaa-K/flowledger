// FlowLedger standard and default expense/income categories
// Unified across transactions, budgets, recurring rules, and AI tools
const STANDARD_CATEGORIES = [
  'Food',
  'Transport',
  'Shopping',
  'Entertainment',
  'Health',
  'Bills',
  'Other'
];

const DEFAULT_CATEGORIES = [
  'Food',
  'Transport',
  'Shopping',
  'Entertainment',
  'Health',
  'Bills',
  'Salary',
  'Freelance',
  'Investment',
  'Other'
];

const CATEGORY_ALIASES = {
  'food & dining': 'Food',
  'food and dining': 'Food',
  'groceries': 'Food',
  'dining': 'Food',
  'restaurant': 'Food',
  'transportation': 'Transport',
  'travel': 'Transport',
  'fuel': 'Transport',
  'commute': 'Transport',
  'bills & utilities': 'Bills',
  'bills and utilities': 'Bills',
  'utilities': 'Bills',
  'housing': 'Bills',
  'rent': 'Bills',
  'medical': 'Health',
  'healthcare': 'Health',
  'retail': 'Shopping',
  'investments': 'Investment',
  'savings': 'Investment'
};

module.exports = {
  DEFAULT_CATEGORIES,
  STANDARD_CATEGORIES,
  CATEGORY_ALIASES,
  defaultCategories: DEFAULT_CATEGORIES,
  standardCategories: STANDARD_CATEGORIES
};
