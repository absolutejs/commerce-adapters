import { test, expect } from 'bun:test';
import { createDubowFulfillment } from './index';
test('read one authenticated customer order with no submission', async () => {
	const row = {
		CustomerPo: 'PO',
		OrderID: 12,
		CustomerID: 3,
		OrderStatus: 'Partially Shipped',
		UniqueTrackingNumbers: [{ TrackingNumber: 'track' }]
	};
	let rows: unknown[] = [row],
		authenticated = true;
	const inputs: unknown[] = [];
	const provider = createDubowFulfillment(
		{
			userId: 2,
			password: 'local',
			sandbox: true,
			fetch: async (url, init) => {
				expect(String(url)).toEndWith('/orders/status');
				inputs.push(JSON.parse(String(init?.body)).RequestItems);
				return Response.json({
					ResponseSummary: {
						IsSuccess: true,
						Authorization: { IsAuthenticated: authenticated }
					},
					Orders: rows
				});
			}
		},
		{ contactId: 2, customerId: 3, shipMethod: 'UPS' }
	);
	const order = await provider.getOrderByExternalId('PO');
	expect(order.status).toBe('partially_shipped');
	expect(order.tracking).toEqual([{ trackingNumber: 'track' }]);
	expect(order.raw).toBeUndefined();
	rows = [{ ...row, OrderStatus: 'Shipped' }];
	expect((await provider.getOrder('12')).status).toBe('shipped');
	expect(inputs).toEqual([[{ CustomerPo: 'PO' }], [{ OrderID: 12 }]]);
	for (const group of [
		[],
		[row, row],
		[{ ...row, CustomerPo: 'other' }],
		[{ ...row, CustomerID: 5 }],
		[{ ...row, OrderStatus: 'unknown' }]
	]) {
		rows = group;
		await expect(provider.getOrderByExternalId('PO')).rejects.toThrow();
	}
	rows = [row];
	authenticated = false;
	await expect(provider.getOrder('12')).rejects.toThrow();
});
