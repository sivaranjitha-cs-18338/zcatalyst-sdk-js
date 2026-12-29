import { CatalystService } from '@zcatalyst/utils';
import http from 'http';
import { AddressInfo } from 'net';

import { HttpClient } from '../src/http-handler';
import { ResponseType } from '../src/utils/enums';
import { IRequestConfig } from '../src/utils/interfaces';

describe('a connection that drops partway through the response', () => {
	let server: http.Server;
	let url: string;
	let received = 0;
	let status = 200;

	beforeAll((done) => {
		server = http.createServer((req, res) => {
			received++;
			res.writeHead(status, { 'content-length': '100' });
			res.write('[{"id"');
			setTimeout(() => req.socket.destroy(), 20);
		});
		server.listen(0, '127.0.0.1', () => {
			url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/t`;
			done();
		});
	});
	afterAll((done) => {
		server.close(done);
	});

	const send = (extra: Partial<IRequestConfig>) =>
		new HttpClient().send({ url, service: CatalystService.EXTERNAL, auth: false, ...extra });

	it.each([
		['GET', 200, {}],
		['POST', 201, { noResend: true }],
		['PATCH', 200, {}],
		['DELETE', 500, {}],
		['GET', 200, { expecting: ResponseType.STRING }]
	])('rejects a %s with status %i and sends it once', async (method, code, extra) => {
		received = 0;
		status = code;
		await expect(send({ method, ...extra })).rejects.toThrow('aborted');
		expect(received).toBe(1);
	});
});
