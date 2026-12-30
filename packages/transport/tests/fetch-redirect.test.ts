import { ResponseHandler } from '../src/fetch-handler';

describe('browser transport redirects', () => {
	const fetchMock = jest.fn();
	const realFetch = global.fetch;

	beforeEach(() => {
		fetchMock.mockReset();
		fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
		global.fetch = fetchMock;
	});

	afterAll(() => {
		global.fetch = realFetch;
	});

	const request = { url: 'https://data.example.com/t', method: 'POST', auth: false };

	it('tells fetch to fail on a redirect when noRedirect is set', async () => {
		await ResponseHandler.send({ ...request, noRedirect: true });
		expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
	});

	it('leaves other requests following redirects', async () => {
		await ResponseHandler.send(request);
		expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('redirect');
	});
});
