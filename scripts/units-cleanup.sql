-- One-off: move variant units to the four the dashboard now offers (piece, pack, meter, kg).
-- Run once per database after deploying the units change:
--   psql "$DIRECT_URL" -f scripts/units-cleanup.sql
-- Review the first SELECT's output before committing; the transaction rolls back on any error.

-- what is there now
SELECT unit, ("packOfId" IS NOT NULL) AS drawn_from_other_variant, "unitsPerPack", count(*)
FROM "ProductVariant" GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

BEGIN;

-- a pack drawn from another variant (a dozen of pieces) already knows its size
UPDATE "ProductVariant" SET unit = 'pack' WHERE "packOfId" IS NOT NULL;

UPDATE "ProductVariant" SET unit = 'meter' WHERE unit = 'metre';
UPDATE "ProductVariant" SET unit = 'pack', "unitsPerPack" = 12 WHERE unit = 'dozen';

-- carton, box, set, roll, litre: no pack size on record, so sold as one item until an admin sets one
UPDATE "ProductVariant" SET unit = 'piece', "unitsPerPack" = 1
WHERE unit NOT IN ('piece', 'pack', 'meter', 'kg');

COMMIT;

-- packs still missing a size: open these in the dashboard and set "pack of N"
SELECT p.title, v.sku, v.size
FROM "ProductVariant" v JOIN "Product" p ON p.id = v."productId"
WHERE v.unit = 'pack' AND v."unitsPerPack" < 2;
