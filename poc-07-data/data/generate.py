#!/usr/bin/env python3
"""Generate the fictional sales / GST invoice data for POC 07.

Everything here is made up: the seller "Sahyadri Traders Pvt Ltd" (Pune,
Maharashtra), its customers and products. The output is deterministic
(fixed seed), so the committed CSVs and expected.json always match.

  python3 poc-07-data/data/generate.py

writes
  raw/customers/customers.csv
  raw/products/products.csv
  raw/sales/sales.csv          one row per invoice line, FY 2025-26
  expected.json                totals the smoke test compares answers with

GST rules used (simplified for a demo):
  customer in Maharashtra (same state as the seller) -> CGST + SGST, half the rate each
  customer in any other state                        -> IGST at the full rate
"""
import csv
import json
import random
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

SEED = 7
OUT = Path(__file__).resolve().parent
SELLER_STATE = "Maharashtra"

STATES = {  # state -> cities (weights favour the home state)
    "Maharashtra": ["Pune", "Mumbai", "Nagpur", "Nashik", "Aurangabad", "Latur"],
    "Karnataka": ["Bengaluru", "Mysuru", "Hubballi"],
    "Gujarat": ["Ahmedabad", "Surat", "Vadodara"],
    "Tamil Nadu": ["Chennai", "Coimbatore", "Madurai"],
    "Telangana": ["Hyderabad", "Warangal"],
    "Delhi": ["New Delhi"],
    "Uttar Pradesh": ["Lucknow", "Noida", "Kanpur"],
    "West Bengal": ["Kolkata", "Siliguri"],
    "Rajasthan": ["Jaipur", "Udaipur"],
    "Kerala": ["Kochi", "Thiruvananthapuram"],
    "Madhya Pradesh": ["Indore", "Bhopal"],
    "Goa": ["Panaji"],
}
STATE_WEIGHTS = {"Maharashtra": 14, "Karnataka": 7, "Gujarat": 6, "Tamil Nadu": 5, "Telangana": 5,
                 "Delhi": 5, "Uttar Pradesh": 4, "West Bengal": 3, "Rajasthan": 3, "Kerala": 3,
                 "Madhya Pradesh": 3, "Goa": 2}

NAME_A = ["Shree", "Om", "Navkar", "Ganesh", "Sai", "Krishna", "Vinayak", "Laxmi", "Sun", "Royal",
          "Silver", "Green", "Blue", "Star", "Prime", "Metro", "Unity", "Pioneer", "Matrix", "Apex"]
NAME_B = ["Enterprises", "Traders", "Retail", "Distributors", "Agencies", "Mart", "Electronics",
          "Supplies", "Solutions", "Stores"]
SEGMENTS = [("Retailer", 6), ("Distributor", 2), ("Corporate", 2)]
CREDIT = {"Retailer": (2, 5), "Distributor": (10, 25), "Corporate": (5, 15)}  # lakh INR

PRODUCTS = [  # name, category, HSN, GST %, list price (INR)
    ("Basmati Rice 25 kg", "Groceries", "1006", 5, 2150),
    ("Toor Dal 30 kg", "Groceries", "0713", 5, 4200),
    ("Sunflower Oil 15 L", "Groceries", "1512", 5, 2350),
    ("Tea Premium 1 kg", "Groceries", "0902", 5, 540),
    ("Jaggery Cubes 10 kg", "Groceries", "1701", 5, 720),
    ("Ghee 1 L", "Dairy", "0405", 12, 640),
    ("Paneer 5 kg", "Dairy", "0406", 5, 1650),
    ("Dry Fruit Mix 1 kg", "Groceries", "0813", 12, 980),
    ("Namkeen Box 5 kg", "Packaged Food", "2106", 12, 1100),
    ("Biscuit Carton", "Packaged Food", "1905", 18, 860),
    ("Instant Noodles Carton", "Packaged Food", "1902", 18, 720),
    ("Bathing Soap Carton", "Personal Care", "3401", 18, 1250),
    ("Shampoo 1 L", "Personal Care", "3305", 18, 390),
    ("Toothpaste Carton", "Personal Care", "3306", 18, 1480),
    ("Detergent 10 kg", "Home Care", "3402", 18, 1150),
    ("Floor Cleaner 5 L", "Home Care", "3402", 18, 560),
    ("LED Bulb Pack of 10", "Electricals", "8539", 12, 990),
    ("Ceiling Fan", "Electricals", "8414", 18, 2450),
    ("Extension Board", "Electricals", "8536", 18, 420),
    ("Mixer Grinder", "Appliances", "8509", 18, 3350),
    ("Water Purifier", "Appliances", "8421", 18, 9800),
    ("Air Cooler", "Appliances", "8479", 18, 7400),
    ("Smart TV 43 inch", "Electronics", "8528", 28, 26500),
    ("Air Conditioner 1.5 ton", "Electronics", "8415", 28, 34500),
    ("Mobile Phone", "Electronics", "8517", 18, 14200),
]
# Month weights: festive Oct-Nov peak, summer cooling, March year-end push.
MONTH_WEIGHTS = {4: 8, 5: 9, 6: 7, 7: 6, 8: 7, 9: 8, 10: 13, 11: 12, 12: 8, 1: 7, 2: 7, 3: 10}
SEASONAL = {"Air Cooler": {4: 3, 5: 3, 6: 2}, "Air Conditioner 1.5 ton": {4: 2.5, 5: 2.5},
            "Smart TV 43 inch": {10: 2.5, 11: 2}, "Dry Fruit Mix 1 kg": {10: 3, 11: 2.5}}


def r2(x):
    return float(f"{x + 1e-9:.2f}")


def main():
    rnd = random.Random(SEED)

    customers = []
    used = set()
    for i in range(1, 61):
        while True:
            name = f"{rnd.choice(NAME_A)} {rnd.choice(NAME_B)}"
            if name not in used:
                used.add(name)
                break
        state = rnd.choices(list(STATE_WEIGHTS), weights=STATE_WEIGHTS.values())[0]
        segment = rnd.choices([s for s, _ in SEGMENTS], weights=[w for _, w in SEGMENTS])[0]
        customers.append({
            "customer_id": f"C{i:03d}",
            "customer_name": name,
            "city": rnd.choice(STATES[state]),
            "state": state,
            "segment": segment,
            # A numeric column also lets the Glue crawler detect the CSV header
            # (a file with only text columns looks like it has no header).
            "credit_limit": rnd.randint(*CREDIT[segment]) * 100000,
        })

    products = [{"product_id": f"P{i:03d}", "product_name": n, "category": c, "hsn_code": h,
                 "gst_rate": g, "list_price": p} for i, (n, c, h, g, p) in enumerate(PRODUCTS, 1)]

    seg_qty = {"Retailer": (1, 8), "Distributor": (5, 40), "Corporate": (2, 15)}
    lines = []
    start = date(2025, 4, 1)
    days = [start + timedelta(d) for d in range((date(2026, 3, 31) - start).days + 1)]
    day_w = [MONTH_WEIGHTS[d.month] * (0.4 if d.weekday() == 6 else 1) for d in days]
    inv_dates = sorted(rnd.choices(days, weights=day_w, k=1500))  # numbers follow dates
    for n, d in enumerate(inv_dates, 1):
        cust = rnd.choice(customers)
        inv = f"STPL/25-26/{n:05d}"
        weights = [SEASONAL.get(p["product_name"], {}).get(d.month, 1) for p in products]
        picked = set()
        for _ in range(rnd.choices([1, 2, 3, 4], weights=[4, 3, 2, 1])[0]):
            p = rnd.choices(products, weights=weights)[0]
            if p["product_id"] in picked:
                continue
            picked.add(p["product_id"])
            qty = rnd.randint(*seg_qty[cust["segment"]])
            price = r2(p["list_price"] * rnd.uniform(0.95, 1.05))
            disc = rnd.choice([0, 0, 0, 2, 5]) + (5 if cust["segment"] == "Distributor" else 0)
            taxable = r2(qty * price * (1 - disc / 100))
            rate = p["gst_rate"]
            if cust["state"] == SELLER_STATE:
                cgst = sgst = r2(taxable * rate / 200)
                igst = 0.0
            else:
                cgst = sgst = 0.0
                igst = r2(taxable * rate / 100)
            lines.append({
                "invoice_id": inv, "invoice_date": d.isoformat(), "customer_id": cust["customer_id"],
                "product_id": p["product_id"], "quantity": qty, "unit_price": f"{price:.2f}",
                "discount_pct": disc, "taxable_value": f"{taxable:.2f}", "gst_rate": rate,
                "cgst": f"{cgst:.2f}", "sgst": f"{sgst:.2f}", "igst": f"{igst:.2f}",
                "invoice_total": f"{r2(taxable + cgst + sgst + igst):.2f}",
            })
    lines.sort(key=lambda r: (r["invoice_date"], r["invoice_id"], r["product_id"]))

    for name, rows in (("customers", customers), ("products", products), ("sales", lines)):
        (OUT / "raw" / name).mkdir(parents=True, exist_ok=True)
        with open(OUT / "raw" / name / f"{name}.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0]), lineterminator="\n")
            w.writeheader()
            w.writerows(rows)

    # Expected answers for the smoke test (computed the same way SQL would).
    cust = {c["customer_id"]: c for c in customers}
    prod = {p["product_id"]: p for p in products}
    by_state, by_month, by_cat = defaultdict(float), defaultdict(float), defaultdict(float)
    gst = taxable_total = 0.0
    for l in lines:
        t = float(l["taxable_value"])
        g = float(l["cgst"]) + float(l["sgst"]) + float(l["igst"])
        gst += g
        taxable_total += t
        by_state[cust[l["customer_id"]]["state"]] += t
        by_month[l["invoice_date"][:7]] += t
        by_cat[prod[l["product_id"]]["category"]] += t
    top_states = sorted(by_state.items(), key=lambda kv: -kv[1])[:3]
    expected = {
        "rows": {"customers": len(customers), "products": len(products), "sales": len(lines)},
        "invoices": len({l["invoice_id"] for l in lines}),
        "months": len(by_month),
        "total_gst": round(gst, 2),
        "total_taxable": round(taxable_total, 2),
        "top3_states_by_taxable": [s for s, _ in top_states],
        "taxable_2026_03": round(by_month["2026-03"], 2),
        "top_category": max(by_cat.items(), key=lambda kv: kv[1])[0],
    }
    (OUT / "expected.json").write_text(json.dumps(expected, indent=2) + "\n")
    print(json.dumps(expected, indent=2))


if __name__ == "__main__":
    main()
