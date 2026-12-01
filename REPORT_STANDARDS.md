# Regional report standards

LexChrono uses one **case report profile** for every report export.

## Fields

- Regional preset
- Jurisdiction
- Court / tribunal
- Date style: ISO (`2021-03-04`), day-month-year (`4 March 2021`) or month-day-year (`March 4, 2021`)
- Exhibit label (for example `Exhibit`, `Production` or `Annex`)
- Confidentiality footer
- Prepared for (optional)

## Built-in presets

- Generic international
- United States — Federal
- United States — State
- England & Wales
- Scotland
- Canada
- Australia
- European Union
- Custom

Presets control presentation and wording only. They do **not** certify compliance with a court's rules, forms, citation style, bundle index or e-filing requirements. Verify the local practice direction before filing.

## Export destination

At the top of Reports & Exports:

1. **Reports folder in the case** — creates `<case>/Reports/` automatically.
2. **Choose a folder** — exports to a folder the user selects.
3. **Ask me each time** — opens the save dialog inside the chosen folder.

Automatic exports add a time suffix instead of overwriting an existing report.

## Applied to

- Chronology PDF / DOCX / HTML
- Exhibit list PDF / DOCX
- Print packet PDF
- Case summary slides
- Forensic metadata audit PDF / HTML
- Case bundle filename/path (report context applies)
- Presentation log and annotation reports (PDF)
