# PAL V21 Core ID corrections

Based on PAL V20 Ranked Core ID, which was based on the confirmed V19 package.

- Added Ask Bob as an input in both standalone and Build Boxes ID screens.
- An Ask Bob input checks Ask Bob, Rear Head, Cylinder, and Front Head columns; a reading scores at most once per Part Number.
- Rear Head, Cylinder, and Front Head continue to check their own column plus Ask Bob.
- Updated the two legacy Build Boxes label paths to print PART and CORE, not only PART.
- Labels require a known core number.
- Preserved the separate standalone and Build Boxes workflows.

No database migration or deployment performed. Test both label printing paths and both ID screens before production deployment.
