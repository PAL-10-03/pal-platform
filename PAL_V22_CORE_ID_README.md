# PAL V22: Core ID to existing Add to Box flow

Based directly on PAL V21 BAA Ask Bob and Dual Number Labels ZIP supplied in this conversation.

- Core ID in Build Boxes now displays **Add to Box** rather than **Use in Find Match**.
- Clicking it submits the identified Part Number through the existing Build Boxes Find Match form, automatically opening its existing match/price/quantity/Add to Box controls. This intentionally does not add quantity 1 without confirmation.
- The existing price-list restrictions, quantity input, save-to-active-box endpoint, and pending lookup safeguards remain unchanged.
- The standalone ID screen has no Add to Box button.
- V21 Ask Bob cross-field matching and PART + CORE label printing are retained.
- No Newstart files, database records, or database schemas changed.

Checks: JavaScript syntax and ZIP integrity. No live Render/Clerk/Supabase end-to-end test performed. Test Core Shipping with a priced item, an unpriced item, and quantity greater than one before production use.
