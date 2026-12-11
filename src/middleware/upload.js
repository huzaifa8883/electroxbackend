const multer = require('multer');
const { MAX_BYTES } = require('../controllers/productImageWebp');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1, fields: 0, parts: 2 },
});

module.exports = upload;
