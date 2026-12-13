#!/usr/bin/env node

// Nu porni job-ul cron atunci cand trimitem un email de test.
process.env.NODE_ENV = 'test';
require('dotenv').config();

const { getTransporter } = require('../src/jobs/scheduler');

/**
 * Ruleaza testul manual de email: verifica argumentul destinatarului,
 * valideaza conexiunea SMTP si trimite un mesaj de proba.
 * Schedulerul cron este dezactivat in acest script prin NODE_ENV=test.
 * @return {!Promise<void>}
 */
async function main() {
  const recipient = process.argv[2];

  if (!recipient) {
    console.error('Utilizare: npm run test:email -- destinatar@example.com');
    process.exitCode = 1;
    return;
  }

  const mailer = getTransporter();
  if (!mailer) {
    console.error(
      'Configurare SMTP incompleta. Verifica SMTP_USER, SMTP_PASS si SMTP_FROM in fisierul .env.'
    );
    process.exitCode = 1;
    return;
  }

  try {
    await mailer.verify();
    console.log('Autentificarea SMTP si conexiunea Gmail sunt valide.');

    const result = await mailer.sendMail({
      from: process.env.SMTP_FROM,
      to: recipient,
      subject: 'Campus Sports Booking - test SMTP',
      text: [
        'Acesta este un mesaj de test pentru integrarea KAN-84.',
        '',
        'Daca ai primit acest email, trimiterea prin Gmail SMTP functioneaza.',
      ].join('\n'),
    });

    console.log('Email de test trimis. Message ID:', result.messageId);
  } catch (error) {
    console.error('Testul SMTP a esuat:', error.message);
    process.exitCode = 1;
  } finally {
    mailer.close();
  }
}

main().catch((error) => {
  console.error('Testul email s-a incheiat cu o eroare:', error.message);
  process.exitCode = 1;
});
