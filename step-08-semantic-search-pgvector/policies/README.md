# Sales policies

Made-up sales policies for two companies, for search by meaning (step 8). `npm run embed` loads each folder into one company, one passage per numbered rule, and every answer cites the file and the line the rule starts on.

- `company-a/`: a company on the shared tier. New customers may get up to 15% off. Rule 6 of each file names a product code (CL-2208, TN-1050, PP-500), for the word-search experiment in `evals/retrieval.json`.
- `company-b/`: a company on the enterprise tier, with its own database. New customers may get up to 10% off, and its credit terms are stricter.

Keep each rule on its own numbered line. If you change a rule, run `npm run embed` again so its embedding matches the new text.

The questions in `evals/retrieval.json` cite these files by line. If you add or move a rule, update the expected lines there and run `npm run eval:retrieval` again.
