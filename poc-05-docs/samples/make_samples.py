"""Generate the fictional sample documents for POC 05.

Every name, number and company here is invented; the GSTINs and PAN only have
a valid *format* so the validation rules can be exercised. Each image carries a
SPECIMEN mark. Run: python3 make_samples.py  (needs Pillow).
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).parent
FONT_DIR = Path("/usr/share/fonts/truetype/dejavu")


def font(size, bold=False):
    name = "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"
    try:
        return ImageFont.truetype(str(FONT_DIR / name), size)
    except OSError:
        return ImageFont.load_default(size)


def right(draw, x, y, text, f):
    w = draw.textlength(text, font=f)
    draw.text((x - w, y), text, font=f, fill="black")


def invoice(path, buyer, buyer_gstin, items, taxes, total_printed, invoice_no):
    img = Image.new("RGB", (1240, 1754), "white")
    d = ImageDraw.Draw(img)
    f, fb, fs, fh = font(26), font(26, True), font(22), font(44, True)

    d.rectangle((60, 40, 1180, 90), fill=(255, 236, 236))
    d.text((80, 50), "SPECIMEN - FICTIONAL TEST DATA - NOT A REAL INVOICE", font=fs, fill=(170, 0, 0))

    d.text((80, 130), "TAX INVOICE", font=fh, fill="black")
    d.text((80, 210), "Sahyadri Cloud Supplies Pvt Ltd", font=fb, fill="black")
    d.text((80, 250), "Office 4, Example Tech Park, Pune 411001", font=f, fill="black")
    d.text((80, 290), "GSTIN: 27AAACM1234Q1ZB", font=f, fill="black")

    d.text((800, 210), f"Invoice No: {invoice_no}", font=f, fill="black")
    d.text((800, 250), "Date: 20/10/2026", font=f, fill="black")

    d.text((80, 370), "Bill To:", font=fb, fill="black")
    d.text((80, 410), buyer, font=f, fill="black")
    d.text((80, 450), f"GSTIN: {buyer_gstin}", font=f, fill="black")
    d.text((80, 490), "Contact: Rahul Deshmukh, +91 98220 12345", font=f, fill="black")

    top = 580
    d.line((80, top, 1160, top), fill="black", width=2)
    d.text((90, top + 12), "Description", font=fb, fill="black")
    right(d, 760, top + 12, "Qty", fb)
    right(d, 950, top + 12, "Rate", fb)
    right(d, 1150, top + 12, "Amount", fb)
    d.line((80, top + 55, 1160, top + 55), fill="black", width=1)
    y = top + 75
    for desc, qty, rate, amount in items:
        d.text((90, y), desc, font=f, fill="black")
        right(d, 760, y, qty, f)
        right(d, 950, y, rate, f)
        right(d, 1150, y, amount, f)
        y += 50
    d.line((80, y + 10, 1160, y + 10), fill="black", width=1)

    y += 40
    subtotal = sum(float(a.replace(",", "")) for *_, a in items)
    for label, value in [("Subtotal", f"{subtotal:,.2f}"), *taxes]:
        right(d, 950, y, label, f)
        right(d, 1150, y, value, f)
        y += 45
    d.line((700, y + 5, 1160, y + 5), fill="black", width=2)
    right(d, 950, y + 20, "Total", fb)
    right(d, 1150, y + 20, f"₹{total_printed}", fb)

    d.text((80, 1600), "This is a computer generated specimen for software testing.", font=fs, fill=(90, 90, 90))
    img.save(path)


def pan_card(path):
    img = Image.new("RGB", (1012, 638), (236, 242, 248))
    d = ImageDraw.Draw(img)
    f, fb, fs, fl = font(26), font(30, True), font(20), font(40, True)
    d.rectangle((0, 0, 1012, 70), fill=(40, 70, 110))
    d.text((30, 18), "SPECIMEN - Permanent Account Number Card (fictional)", font=font(26, True), fill="white")
    d.rectangle((760, 110, 960, 330), outline=(120, 120, 120), width=2)
    d.text((800, 205), "PHOTO", font=fs, fill=(120, 120, 120))

    d.text((40, 110), "Permanent Account Number", font=fs, fill=(60, 60, 60))
    d.text((40, 140), "ABCPD1234E", font=fl, fill="black")
    d.text((40, 220), "Name", font=fs, fill=(60, 60, 60))
    d.text((40, 248), "RAHUL DESHMUKH", font=fb, fill="black")
    d.text((40, 320), "Father's Name", font=fs, fill=(60, 60, 60))
    d.text((40, 348), "SURESH DESHMUKH", font=fb, fill="black")
    d.text((40, 420), "Date of Birth", font=fs, fill=(60, 60, 60))
    d.text((40, 448), "15/08/1994", font=fb, fill="black")
    d.text((40, 560), "Not a valid identity document. Created for OCR testing only.", font=fs, fill=(170, 0, 0))

    mark = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(mark).text((300, 250), "SPECIMEN", font=font(110, True), fill=(200, 0, 0, 45))
    img = Image.alpha_composite(img.convert("RGBA"), mark.rotate(18, center=(506, 319))).convert("RGB")
    img.save(path)


if __name__ == "__main__":
    items = [
        ("Cloud consulting - 10 hrs", "10", "1,000.00", "10,000.00"),
        ("Terraform module review", "1", "5,000.00", "5,000.00"),
    ]
    # Correct intra-state invoice (Maharashtra -> Maharashtra): all checks pass.
    invoice(OUT / "invoice-ok.png", "Manjara Demo Traders", "27AABCP5678K1ZV", items,
            [("CGST @ 9%", "1,350.00"), ("SGST @ 9%", "1,350.00")], "17,700.00", "SCS/2026/0142")
    # Inter-state buyer (Karnataka) charged CGST + SGST, and a wrong total: needs_review.
    invoice(OUT / "invoice-needs-review.png", "Kaveri Demo Retail", "29AABCP5678K1ZR", items,
            [("CGST @ 9%", "1,350.00"), ("SGST @ 9%", "1,350.00")], "18,200.00", "SCS/2026/0143")
    pan_card(OUT / "pan-specimen.png")
    print("written:", *sorted(p.name for p in OUT.glob("*.png")))
