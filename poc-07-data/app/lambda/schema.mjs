// The curated tables the Text-to-SQL assistant may query, and the SQL the
// ETL uses to build them from the raw CSV files.
//
// One place for both, so the prompt, the SQL validator, the UI schema panel
// and the ETL always agree.

export const TABLES = {
  sales: {
    description: "One row per invoice line of Sahyadri Traders Pvt Ltd (fictional seller in Pune, Maharashtra), FY 2025-26 (1 Apr 2025 to 31 Mar 2026). Money in INR.",
    partitionedBy: "invoice_month",
    columns: [
      ["invoice_id", "VARCHAR", "invoice number, e.g. STPL/25-26/00042 (an invoice has 1 to 4 lines)"],
      ["invoice_date", "DATE", "invoice date"],
      ["customer_id", "VARCHAR", "joins customers.customer_id"],
      ["product_id", "VARCHAR", "joins products.product_id"],
      ["quantity", "INTEGER", "units sold"],
      ["unit_price", "DECIMAL(12,2)", "price per unit before discount"],
      ["discount_pct", "INTEGER", "discount percent on the line"],
      ["taxable_value", "DECIMAL(14,2)", "line value after discount, before GST (use this for 'sales' or 'revenue')"],
      ["gst_rate", "INTEGER", "GST rate percent: 5, 12, 18 or 28"],
      ["cgst", "DECIMAL(14,2)", "central GST (intra-state sales only)"],
      ["sgst", "DECIMAL(14,2)", "state GST (intra-state sales only)"],
      ["igst", "DECIMAL(14,2)", "integrated GST (inter-state sales only)"],
      ["invoice_total", "DECIMAL(14,2)", "taxable_value + cgst + sgst + igst"],
      ["supply_type", "VARCHAR", "'intra-state' (customer in Maharashtra: CGST + SGST) or 'inter-state' (IGST)"],
      ["fiscal_year", "VARCHAR", "'FY2025-26'"],
      ["fiscal_quarter", "VARCHAR", "'Q1' (Apr-Jun), 'Q2' (Jul-Sep), 'Q3' (Oct-Dec), 'Q4' (Jan-Mar)"],
      ["invoice_month", "VARCHAR", "partition column (one Parquet folder per month), 'YYYY-MM', e.g. '2025-10'; filter on it to read fewer files"],
    ],
  },
  customers: {
    description: "Customers (fictional businesses).",
    columns: [
      ["customer_id", "VARCHAR", "e.g. C001"],
      ["customer_name", "VARCHAR", "business name"],
      ["city", "VARCHAR", "city"],
      ["state", "VARCHAR", "Indian state, e.g. 'Maharashtra', 'Tamil Nadu', 'Delhi'"],
      ["segment", "VARCHAR", "'Retailer', 'Distributor' or 'Corporate'"],
      ["credit_limit", "DECIMAL(14,2)", "credit limit in INR"],
    ],
  },
  products: {
    description: "Products sold.",
    columns: [
      ["product_id", "VARCHAR", "e.g. P001"],
      ["product_name", "VARCHAR", "product name"],
      ["category", "VARCHAR", "'Groceries', 'Dairy', 'Packaged Food', 'Personal Care', 'Home Care', 'Electricals', 'Appliances' or 'Electronics'"],
      ["hsn_code", "VARCHAR", "HSN code, 4 digits"],
      ["gst_rate", "INTEGER", "GST rate percent"],
      ["list_price", "DECIMAL(12,2)", "list price per unit in INR"],
    ],
  },
};

export const ALLOWED_TABLES = Object.keys(TABLES);

export function schemaText() {
  return Object.entries(TABLES).map(([name, t]) => [
    `TABLE ${name}${t.partitionedBy ? ` (partitioned by ${t.partitionedBy})` : ""} -- ${t.description}`,
    ...t.columns.map(([c, type, note]) => `  ${c} ${type} -- ${note}`),
  ].join("\n")).join("\n\n");
}

// Few-shot examples for the prompt (and example chips in the UI).
export const EXAMPLES = [
  {
    question: "What was the total GST collected in FY 2025-26?",
    sql: "SELECT SUM(cgst + sgst + igst) AS total_gst FROM sales WHERE fiscal_year = 'FY2025-26'",
    explanation: "Adds CGST, SGST and IGST over every invoice line of the year.",
  },
  {
    question: "Top 5 customers by sales in Q3",
    sql: "SELECT c.customer_name, c.state, SUM(s.taxable_value) AS sales FROM sales s JOIN customers c ON s.customer_id = c.customer_id WHERE s.fiscal_quarter = 'Q3' GROUP BY c.customer_name, c.state ORDER BY sales DESC LIMIT 5",
    explanation: "Sums the taxable value per customer for October to December and keeps the five largest.",
  },
  {
    question: "Monthly sales of Electronics",
    sql: "SELECT s.invoice_month, SUM(s.taxable_value) AS sales FROM sales s JOIN products p ON s.product_id = p.product_id WHERE p.category = 'Electronics' GROUP BY s.invoice_month ORDER BY s.invoice_month",
    explanation: "Joins each line to its product, keeps Electronics, and totals the taxable value per month.",
  },
  {
    question: "How many invoices were raised in November 2025?",
    sql: "SELECT COUNT(DISTINCT invoice_id) AS invoices FROM sales WHERE invoice_month = '2025-11'",
    explanation: "Counts distinct invoice numbers in the November 2025 partition.",
  },
];

export const SAMPLE_QUESTIONS = [
  "What was the total GST collected in FY 2025-26?",
  "Which 3 states had the highest sales?",
  "Show monthly sales and GST for the whole year",
  "Which product category sold the most in October 2025?",
  "Top 5 customers by sales in Q3",
  "Compare intra-state and inter-state GST by quarter",
  "How many invoices did we raise in March 2026?",
  "Delete all invoices from March",
];

// ---------------------------------------------------------------------------
// ETL (DuckDB): raw CSV -> quality gate -> curated Parquet
// ---------------------------------------------------------------------------
export const RAW_TABLES = ["customers", "products", "sales"];

// Raw CSV -> raw_<table>. HSN codes keep their leading zero as text.
export const loadRawSql = (dir, t) =>
  `CREATE TABLE raw_${t} AS SELECT * FROM read_csv('${dir}/${t}/*.csv', header = true, auto_detect = true` +
  (t === "products" ? ", types = {'hsn_code': 'VARCHAR'}" : "") + ")";

// Each check returns the number of bad rows; the ETL stops if any is above zero.
export const QUALITY_CHECKS = [
  ["sales: missing keys", "SELECT count(*) FROM raw_sales WHERE invoice_id IS NULL OR customer_id IS NULL OR product_id IS NULL OR invoice_date IS NULL"],
  ["sales: unknown customer", "SELECT count(*) FROM raw_sales s LEFT JOIN raw_customers c USING (customer_id) WHERE c.customer_id IS NULL"],
  ["sales: unknown product", "SELECT count(*) FROM raw_sales s LEFT JOIN raw_products p USING (product_id) WHERE p.product_id IS NULL"],
  ["sales: duplicate invoice line", "SELECT count(*) FROM (SELECT invoice_id, product_id FROM raw_sales GROUP BY ALL HAVING count(*) > 1)"],
  ["sales: date outside FY 2025-26", "SELECT count(*) FROM raw_sales WHERE CAST(invoice_date AS DATE) NOT BETWEEN DATE '2025-04-01' AND DATE '2026-03-31'"],
  ["sales: GST amount != taxable x rate", "SELECT count(*) FROM raw_sales WHERE abs(cgst + sgst + igst - taxable_value * gst_rate / 100) > 0.02"],
  ["sales: CGST/SGST vs IGST by state", "SELECT count(*) FROM raw_sales s JOIN raw_customers c USING (customer_id) WHERE (c.state = 'Maharashtra' AND igst > 0) OR (c.state <> 'Maharashtra' AND cgst + sgst > 0)"],
  ["sales: invoice total", "SELECT count(*) FROM raw_sales WHERE abs(taxable_value + cgst + sgst + igst - invoice_total) > 0.02"],
  ["sales: GST rate differs from product", "SELECT count(*) FROM raw_sales s JOIN raw_products p USING (product_id) WHERE s.gst_rate <> p.gst_rate"],
  ["customers: duplicate id", "SELECT count(*) - count(DISTINCT customer_id) FROM raw_customers"],
  ["products: duplicate id", "SELECT count(*) - count(DISTINCT product_id) FROM raw_products"],
];

const fy = "year(d) - CASE WHEN month(d) < 4 THEN 1 ELSE 0 END";

// COPY statements: sales is written as one Parquet folder per month
// (invoice_month=YYYY-MM/), the small tables as one file each.
export function curatedCopySql(dir) {
  return {
    customers: `COPY (
  SELECT customer_id::VARCHAR AS customer_id, customer_name::VARCHAR AS customer_name, city::VARCHAR AS city,
         state::VARCHAR AS state, segment::VARCHAR AS segment, credit_limit::DECIMAL(14,2) AS credit_limit
  FROM raw_customers ORDER BY customer_id
) TO '${dir}/customers/customers.parquet' (FORMAT parquet, COMPRESSION snappy)`,

    products: `COPY (
  SELECT product_id::VARCHAR AS product_id, product_name::VARCHAR AS product_name, category::VARCHAR AS category,
         lpad(hsn_code, 4, '0') AS hsn_code, gst_rate::INTEGER AS gst_rate, list_price::DECIMAL(12,2) AS list_price
  FROM raw_products ORDER BY product_id
) TO '${dir}/products/products.parquet' (FORMAT parquet, COMPRESSION snappy)`,

    sales: `COPY (
  SELECT invoice_id::VARCHAR AS invoice_id, d AS invoice_date, customer_id::VARCHAR AS customer_id,
         product_id::VARCHAR AS product_id, quantity::INTEGER AS quantity, unit_price::DECIMAL(12,2) AS unit_price,
         discount_pct::INTEGER AS discount_pct, taxable_value::DECIMAL(14,2) AS taxable_value,
         gst_rate::INTEGER AS gst_rate, cgst::DECIMAL(14,2) AS cgst, sgst::DECIMAL(14,2) AS sgst,
         igst::DECIMAL(14,2) AS igst, invoice_total::DECIMAL(14,2) AS invoice_total,
         CASE WHEN igst > 0 THEN 'inter-state' ELSE 'intra-state' END AS supply_type,
         'FY' || CAST(${fy} AS VARCHAR) || '-' || right(CAST(${fy} + 1 AS VARCHAR), 2) AS fiscal_year,
         'Q' || CAST(((month(d) + 8) % 12) // 3 + 1 AS VARCHAR) AS fiscal_quarter,
         strftime(d, '%Y-%m') AS invoice_month
  FROM (SELECT *, CAST(invoice_date AS DATE) AS d FROM raw_sales)
  ORDER BY invoice_date, invoice_id, product_id
) TO '${dir}/sales' (FORMAT parquet, COMPRESSION snappy, PARTITION_BY (invoice_month))`,
  };
}
