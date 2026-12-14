
const router = require("express").Router();
const path = require("path");
const c = require("../controllers/productsController");
const upload = require("../middleware/upload");
const { verifyToken, requirePermission } = require("../middleware/auth");

router.use(verifyToken);

// Allows the upload if the user can either create or edit products
function canUploadImage(req, res, next) {
  if (req.user?.is_system) return next();

  const perm = (req.user?.permissions || []).find(
    (p) => p.module === "products"
  );

  if (perm?.can_create || perm?.can_edit) return next();

  return res.status(403).json({
    error: "You don't have permission to upload product images",
  });
}

const receiveImage = upload.single("image");

router.post(
  "/upload-image",
  canUploadImage,
  (req, res, next) => {
    receiveImage(req, res, (err) => {
      if (!err) return next();

      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: "Image must be 15 MB or smaller.",
        });
      }

      return res.status(400).json({
        error: "Invalid image upload. Select one image at a time.",
      });
    });
  },
  c.uploadImage
);

// Get all products
router.get(
  "/",
  requirePermission("products", "view"),
  c.getProducts
);

// Demand & Sellability CSV snapshot
// CSV is stored in the same routes directory
router.get(
  "/demand-snapshot",
  requirePermission("products", "view"),
  (req, res, next) => {
    const csvPath = path.join(
      __dirname,
      "electrox_products.csv"
    );

    res.set("Cache-Control", "private, no-store");

    res.type("text/csv").sendFile(csvPath, (err) => {
      if (err) next(err);
    });
  }
);

// Get single product
router.get(
  "/:id",
  requirePermission("products", "view"),
  c.getProductById
);

// Create product
router.post(
  "/",
  requirePermission("products", "create"),
  c.createProduct
);

// Update product
router.put(
  "/:id",
  requirePermission("products", "edit"),
  c.updateProduct
);

// Assign product box
router.patch(
  "/:id/box",
  requirePermission("products", "edit"),
  c.assignBox
);

// Adjust product stock
router.patch(
  "/:id/stock",
  requirePermission("products", "edit"),
  c.adjustStock
);

// Delete product
router.delete(
  "/:id",
  requirePermission("products", "delete"),
  c.deleteProduct
);

module.exports = router;
