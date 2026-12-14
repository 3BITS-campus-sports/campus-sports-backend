const router = require('express').Router();
const sequelize = require('../db');
const {requireAuth, requireRole} = require('../middleware/auth');

// Cheia din tabela app_settings folosita de fn_ron_to_eur (schema SQL)
const RATE_KEY = 'eur_ron_rate';
// Limite de bun-simt pentru cursul EUR/RON (evita valori introduse gresit)
const MIN_RATE = 1;
const MAX_RATE = 10;

/**
 * Trimite o eroare in formatul folosit de tot API-ul: { error: { code, message } }.
 * @param {!Object} res Raspunsul Express.
 * @param {number} status Codul HTTP.
 * @param {string} code Codul erorii.
 * @param {string} message Mesajul pentru utilizator.
 * @return {!Object}
 */
function sendError(res, status, code, message) {
  return res.status(status).json({error: {code, message}});
}

// GET /api/v1/settings/eur-rate - Cursul EUR/RON curent (public, KAN-82)
router.get('/eur-rate', async (req, res, next) => {
  try {
    const [[row]] = await sequelize.query(
        'SELECT setting_value, description FROM app_settings WHERE setting_key = :key',
        {replacements: {key: RATE_KEY}});
    if (!row) {
      return sendError(res, 404, 'NOT_FOUND', 'Cursul EUR/RON nu este configurat.');
    }
    res.json({rate: Number(row.setting_value), description: row.description});
  } catch (err) {
    next(err);
  }
});

// PUT /api/v1/settings/eur-rate - Modificare curs EUR/RON (doar ADMIN, KAN-82)
router.put('/eur-rate', requireAuth, requireRole(['ADMIN']), async (req, res, next) => {
  const rate = Number(req.body?.rate);
  if (!Number.isFinite(rate) || rate < MIN_RATE || rate > MAX_RATE) {
    return sendError(res, 400, 'VALIDATION',
        `Cursul trebuie să fie un număr între ${MIN_RATE} și ${MAX_RATE} (ex. 4.97).`);
  }
  const value = rate.toFixed(4);

  try {
    await sequelize.query(
        `INSERT INTO app_settings (setting_key, setting_value, description)
         VALUES (:key, :value, :description)
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value,
           description = EXCLUDED.description`,
        {replacements: {key: RATE_KEY, value, description: `Curs configurat din Panoul Admin: 1 EUR = ${value} RON`}});
    res.json({rate: Number(value)});
  } catch (err) {
    next(err);
  }
});

module.exports = router;
