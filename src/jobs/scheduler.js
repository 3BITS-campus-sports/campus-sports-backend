const cron = require('node-cron');
const nodemailer = require('nodemailer');
const sequelize = require('../db');

const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = process.env.SMTP_SECURE === 'true';
const REMINDER_TIME_ZONE = 'Europe/Bucharest';

let transporter = null;
let isJobRunning = false;

/**
 * Creeaza si returneaza transportul Nodemailer pentru serverul SMTP configurat.
 * Verifica variabilele necesare din .env si reutilizeaza transportul dupa creare.
 * Returneaza null daca datele SMTP lipsesc, astfel incat rezervarile sa nu fie
 * revendicate din baza de date atunci cand trimiterea emailurilor nu este configurata.
 * @return {?import('nodemailer').Transporter} Transportul SMTP sau null.
 */
function getTransporter() {
  const requiredSettings = ['SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  const missingSettings = requiredSettings.filter((key) => !process.env[key]);

  if (missingSettings.length > 0) {
    return null;
  }
  if (!Number.isInteger(SMTP_PORT) || SMTP_PORT < 1 || SMTP_PORT > 65535) {
    throw new Error('SMTP_PORT trebuie sa fie un port valid (1-65535).');
  }

  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }

  return transporter;
}

/**
 * Inlocuieste caracterele speciale HTML cu entitatile corespunzatoare.
 * Astfel, valorile dinamice nu pot injecta markup in continutul HTML al emailului.
 * @param {*} value Valoarea care trebuie inclusa in continutul HTML.
 * @return {string} Valoarea escapata pentru folosirea in HTML.
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

/**
 * Formateaza data si ora rezervarii pentru afisarea in mesajul trimis utilizatorului.
 * Foloseste limba romana si fusul orar Europe/Bucharest.
 * @param {string|Date} value Data si ora rezervarii.
 * @return {string} Data si ora intr-un format usor de citit.
 */
function formatBookingTime(value) {
  return new Intl.DateTimeFormat('ro-RO', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: REMINDER_TIME_ZONE,
  }).format(new Date(value));
}

/**
 * Construieste continutul reminderului in format text si HTML.
 * Foloseste datele utilizatorului, facilitatea si ora rezervarii
 * returnate de functia SQL claim_due_reminders().
 * @param {!Object} reminder Datele rezervarii pentru care se trimite reminderul.
 * @return {!Object} Obiectul de mesaj asteptat de Nodemailer.
 */
function buildReminderEmail(reminder) {
  const facilityName = reminder.facility_name;
  const startsAt = formatBookingTime(reminder.start_time);

  return {
    from: process.env.SMTP_FROM,
    to: reminder.email,
    subject: 'Reminder: rezervarea ta la ' + facilityName,
    text: [
      'Buna, ' + reminder.full_name + '!',
      '',
      'Iti reamintim ca ai o rezervare la ' + facilityName + '.',
      'Data si ora: ' + startsAt + '.',
      '',
      'Te rugam sa ajungi cu cateva minute inainte de intervalul rezervat.',
      '',
      'Campus Sports Booking',
    ].join('\n'),
    html: '<p>Buna, ' + escapeHtml(reminder.full_name) + '!</p>' +
      '<p>Iti reamintim ca ai o rezervare la <strong>' +
      escapeHtml(facilityName) + '</strong>.</p>' +
      '<p><strong>Data si ora:</strong> ' + escapeHtml(startsAt) + '</p>' +
      '<p>Te rugam sa ajungi cu cateva minute inainte de intervalul rezervat.</p>' +
      '<p>Campus Sports Booking</p>',
  };
}

/**
 * Reseteaza marcajul reminder_sent_at dupa un esec de trimitere.
 * Actualizarea se aplica numai rezervarilor care sunt inca CONFIRMED,
 * pentru ca job-ul periodic sa le poata revendica si incerca din nou.
 * @param {number} bookingId Identificatorul rezervarii.
 * @return {!Promise<void>} Promisiune rezolvata dupa actualizarea bazei de date.
 */
async function releaseReminderClaim(bookingId) {
  await sequelize.query(
    `UPDATE bookings
        SET reminder_sent_at = NULL
      WHERE booking_id = :bookingId
        AND status = 'CONFIRMED'`,
    { replacements: { bookingId } }
  );
}

/**
 * Trimite un reminder prin transportul SMTP primit ca parametru.
 * In caz de eroare, inregistreaza problema si elibereaza revendicarea
 * rezervarii pentru o noua incercare la urmatoarea rulare a job-ului.
 * @param {!Object} reminder Datele rezervarii pentru email.
 * @param {!import('nodemailer').Transporter} mailer Transportul Nodemailer.
 * @return {!Promise<boolean>} true daca emailul a fost trimis, false in caz de eroare.
 */
async function sendReminder(reminder, mailer) {
  try {
    await mailer.sendMail(buildReminderEmail(reminder));
    console.info('Reminder trimis pentru rezervarea #' + reminder.booking_id + '.');
    return true;
  } catch (error) {
    console.error(
      'Trimiterea reminderului pentru rezervarea #' + reminder.booking_id + ' a esuat:',
      error.message
    );

    try {
      await releaseReminderClaim(reminder.booking_id);
      console.warn(
        'Reminderul pentru rezervarea #' + reminder.booking_id +
        ' a fost eliberat pentru o noua incercare.'
      );
    } catch (releaseError) {
      console.error(
        'Nu s-a putut elibera reminderul pentru rezervarea #' + reminder.booking_id + ':',
        releaseError.message
      );
    }
    return false;
  }
}

/**
 * Executa o runda a job-ului periodic de remindere.
 * Expira rezervarile depasite, verifica configurarea SMTP, revendica din baza
 * de date reminderele ajunse la termen si trimite mesajele pe rand.
 * Indicatorul isJobRunning previne suprapunerea rundelor in acelasi proces.
 * @return {!Promise<void>}
 */
async function runReminderJob() {
  if (isJobRunning) {
    return;
  }

  isJobRunning = true;
  try {
    await sequelize.query('SELECT expire_stale_bookings()');

    const mailer = getTransporter();
    if (!mailer) {
      console.warn('Gmail SMTP nu este configurat. Reminderele nu au fost revendicate.');
      return;
    }

    const [dueReminders] = await sequelize.query('SELECT * FROM claim_due_reminders()');
    for (const reminder of dueReminders) {
      await sendReminder(reminder, mailer);
    }
  } catch (error) {
    console.error('Job-ul de remindere a esuat:', error.message);
  } finally {
    isJobRunning = false;
  }
}

if (process.env.NODE_ENV !== 'test') {
  cron.schedule('* * * * *', runReminderJob, { timezone: REMINDER_TIME_ZONE });
}

module.exports = {
  buildReminderEmail,
  escapeHtml,
  formatBookingTime,
  getTransporter,
  releaseReminderClaim,
  runReminderJob,
  sendReminder,
};
