jest.mock('../src/services/property.service', () => ({ __esModule: true, default: { recordContact: jest.fn(), createProperty: jest.fn() } }));
jest.mock('../src/services/notification.service', () => ({ notifyListingEnquiry: jest.fn().mockResolvedValue({ status: 'created' }) }));
jest.mock('../src/services/listingMatcher.service', () => ({
  recordListingPublished: jest.fn(),
  processListingEvent: jest.fn().mockResolvedValue({ status: 'done' }),
}));
jest.mock('../src/utils/extractProperty', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/services/duplicates/duplicates.service', () => ({
  ...jest.requireActual('../src/services/duplicates/duplicates.service'),
  assertListingQuota: jest.fn().mockResolvedValue(undefined),
  ownDuplicateCandidates: jest.fn().mockResolvedValue([]),
  recordOwnerConfirmed: jest.fn(),
  refreshFingerprint: jest.fn().mockResolvedValue(null),
  scanListing: jest.fn().mockResolvedValue(0),
}));
// The owner has contact details; the contact rule itself is tested in ownerContact.test.ts.
jest.mock('../src/services/ownerContact.service', () => ({
  ...jest.requireActual('../src/services/ownerContact.service'),
  assertCanList: jest.fn().mockResolvedValue(undefined),
}));

import express from 'express';
import request from 'supertest';
import PropertyController from '../src/controllers/propertyController';
import PropertyService from '../src/services/property.service';
import { notifyListingEnquiry } from '../src/services/notification.service';
import { processListingEvent, recordListingPublished } from '../src/services/listingMatcher.service';

const ENQUIRER = { _id: '64b7f0c2a1b2c3d4e5f60001', display_name: 'Bola' };
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.currentUser = ENQUIRER as any; next(); });
app.post('/:pid/contact', PropertyController.recordContact);
app.post('/', PropertyController.addProperty);

const flush = () => new Promise((resolve) => setImmediate(resolve));
const service = PropertyService as jest.Mocked<typeof PropertyService>;
const listing = { _id: 'l1', user: '64b7f0c2a1b2c3d4e5f60002', username: 'Agent Ade', title: 'Flat', price: 1000, listed_for: 'sale' };

beforeEach(() => jest.clearAllMocks());

describe('POST /:pid/contact', () => {
  it('tells the agent about a first-time enquirer, after replying, and never sends internal fields to the client', async () => {
    service.recordContact.mockResolvedValue({ postcode: 'LA-11-U34-ZR-63', owner: false, firstContact: true, listing: listing as any });
    const res = await request(app).post('/l1/contact').send({ channel: 'call' });
    await flush();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, postcode: 'LA-11-U34-ZR-63', owner: false });
    expect(notifyListingEnquiry).toHaveBeenCalledTimes(1);
    expect(notifyListingEnquiry).toHaveBeenCalledWith('64b7f0c2a1b2c3d4e5f60002', 'Agent Ade', expect.objectContaining({
      enquirerId: ENQUIRER._id, enquirerName: 'Bola', listing: expect.objectContaining({ id: 'l1', title: 'Flat' }),
    }));
  });

  it('does not alert for a repeat tap, or for the owner viewing their own listing', async () => {
    service.recordContact.mockResolvedValueOnce({ postcode: null, owner: false, firstContact: false, listing: listing as any });
    await request(app).post('/l1/contact').send({ channel: 'chat' });
    service.recordContact.mockResolvedValueOnce({ postcode: null, owner: true, firstContact: false, listing: null });
    await request(app).post('/l1/contact').send({ channel: 'call' });
    await flush();
    expect(notifyListingEnquiry).not.toHaveBeenCalled();
  });

  it('still answers when the alert fails', async () => {
    service.recordContact.mockResolvedValue({ postcode: null, owner: false, firstContact: true, listing: listing as any });
    (notifyListingEnquiry as jest.Mock).mockRejectedValueOnce(new Error('smtp down'));
    const res = await request(app).post('/l1/contact').send({ channel: 'email' });
    await flush();
    expect(res.status).toBe(200);
  });
});

describe('POST / (publish)', () => {
  it('records the event before replying and matches saved searches after replying', async () => {
    service.createProperty.mockResolvedValue({ _id: 'p9', slug: 'x' } as any);
    (recordListingPublished as jest.Mock).mockResolvedValue('event-1');
    const res = await request(app).post('/').send({ title: 'T' });
    await flush();

    expect(res.status).toBe(201);
    expect(recordListingPublished).toHaveBeenCalledWith('p9');
    expect(processListingEvent).toHaveBeenCalledWith('event-1');
  });

  it('publishes normally even if the event could not be recorded', async () => {
    service.createProperty.mockResolvedValue({ _id: 'p9', slug: 'x' } as any);
    (recordListingPublished as jest.Mock).mockResolvedValue(null);
    const res = await request(app).post('/').send({ title: 'T' });
    await flush();
    expect(res.status).toBe(201);
    expect(processListingEvent).not.toHaveBeenCalled();
  });
});
