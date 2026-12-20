# PAL V20 — BAA ranked Core ID

Based on PAL_V19_BAA_Core_ID_Button_Styling (1).zip. No Newstart code changed.

- The BAA identifier importer accepts the nine-column master spreadsheet (Part Number or Reman Part #, Model, Link, Rear Head, Cylinder, Front Head, Grooves, Ask Bob, Notes). Link reads Excel's embedded hyperlink target, not the displayed 'View Compressor' text.
- Upload is a full replacement, including manual records, matching the V19 implementation; a recovery backup is saved before replacement. This is NOT an automatic migration: upload the master Excel sheet in BAA Database after deploying.
- Ranked matches: each entered Model, Rear Head, Cylinder or Front Head reading counts at most once per Part Number. Rear/Cylinder/Front also search Ask Bob. No eliminations. Grooves are not input or scored. Ignore punctuation and case, O/0, I/1, S/5, G/6. Leading zeroes preserved.
- Results: descending score, Part Number, matched fields, Bob's Notes, groove values, clickable View Compressor, known Core Number(s).
- Standalone ID Cores: Print Label only, no Add to Box. Inside Build Boxes: Use in Find Match retains the existing add-to-box decision flow.
- Print Label now includes Part Number and Core Number; printing is disabled if the current catalog has zero or multiple Core Numbers for that Part Number, to avoid printing a wrong label. Multiple core numbers require a later explicit selection workflow.
- The live Render deployment and its data have not been changed. Validate the ZIP on a staging deployment before production.
