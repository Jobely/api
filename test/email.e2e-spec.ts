import './helpers';
import { Logger } from '@nestjs/common';
import { createServer, IncomingHttpHeaders, Server } from 'http';
import type { AddressInfo } from 'net';
import { loadEnv } from '../src/config/env';
import { BrevoEmailSender } from '../src/email/brevo-email-sender';

/** Faux serveur Brevo : vérifie le format de la requête sans appel réel. */
describe('Envoi par Brevo', () => {
  let server: Server;
  let url: string;
  let reply = { status: 201, body: '{"messageId":"<1@test>"}' };
  let received: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string } | undefined;
  const message = { to: { email: 'afi@demo.test', name: 'Afi' }, subject: 'Sujet', html: '<p>secret-du-lien</p>' };
  const sender = (over = {}) => new BrevoEmailSender({
    ...loadEnv(), brevoApiKey: 'cle-de-test', brevoApiUrl: url, emailSenderAddress: 'rh@demo.test', emailSenderName: 'Jobely', ...over,
  });

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c)).on('end', () => {
        received = { method: req.method, url: req.url, headers: req.headers, body };
        res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('envoie la requête attendue', async () => {
    await sender().send(message);
    expect(received).toMatchObject({ method: 'POST', url: '/v3/smtp/email' });
    expect(received!.headers['api-key']).toBe('cle-de-test');
    expect(JSON.parse(received!.body)).toEqual({
      sender: { email: 'rh@demo.test', name: 'Jobely' }, to: [message.to], subject: 'Sujet', htmlContent: message.html,
    });
  });

  it.each([[401, '{"code":"unauthorized","message":"afi@demo.test"}'], [500, 'pas du json']])(
    'échoue si Brevo répond %i, sans rien divulguer dans les journaux', async (status, body) => {
      reply = { status, body };
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await expect(sender().send(message)).rejects.toThrow('Envoi refusé');
      const output = JSON.stringify(log.mock.calls);
      expect(output).toContain(String(status));
      for (const secret of ['cle-de-test', 'afi@demo.test', 'secret-du-lien']) expect(output).not.toContain(secret);
      log.mockRestore();
    });

  it('échoue si Brevo est injoignable, et se déclare non configuré sans clé ou sans expéditeur', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await expect(sender({ brevoApiUrl: 'http://127.0.0.1:1' }).send(message)).rejects.toThrow('injoignable');
    log.mockRestore();
    expect(sender({ brevoApiKey: undefined }).configured).toBe(false);
    expect(sender({ emailSenderAddress: undefined }).configured).toBe(false);
  });
});
