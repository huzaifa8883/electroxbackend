const router = require("express").Router();
const c = require("../controllers/productsController");
const upload = require("../middleware/upload");
const { verifyToken, requirePermission } = require("../middleware/auth");

router.use(verifyToken);

// Allows the upload if the user can either create or edit products
function canUploadImage(req, res, next) {
  if (req.user?.is_system) return next();
  const perm = (req.user?.permissions || []).find((p) => p.module === "products");
  if (perm?.can_create || perm?.can_edit) return next();
  return res.status(403).json({ error: "You don't have permission to upload product images" });
}

const receiveImage = upload.single("image");
router.post("/upload-image", canUploadImage, (req, res, next) => {
  receiveImage(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "Image must be 15 MB or smaller." });
    return res.status(400).json({ error: "Invalid image upload. Select one image at a time." });
  });
}, c.uploadImage);

router.get("/", requirePermission("products", "view"), c.getProducts);
// Private, read-only original analysis snapshot; before the parameterized route.
router.get("/demand-snapshot", requirePermission("products", "view"), (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  res.type("text/csv").sendFile(require("path").resolve(__dirname, "../../data/electrox_products.csv"), err => { if (err) next(err); });
});
router.get("/:id", requirePermission("products", "view"), c.getProductById);
router.post("/", requirePermission("products", "create"), c.createProduct);
router.put("/:id", requirePermission("products", "edit"), c.updateProduct);
router.patch("/:id/box", requirePermission("products", "edit"), c.assignBox);
router.patch("/:id/stock", requirePermission("products", "edit"), c.adjustStock);
router.delete("/:id", requirePermission("products", "delete"), c.deleteProduct);

module.exports = router;
