import { AppError, id } from '../core/errors.js';
import type { HttpClient } from '../transport/http-client.js';

/** Explicit live-test setup only. Never activate, publish or retry creation. */
export async function createSandboxUniverse(http: HttpClient) {
  const result = await http.request<{ universeId: number; rootPlaceId: number }>(
    'https://apis.roblox.com/universes/v1/universes/create',
    {
      method: 'POST',
      cookieAuth: true,
      body: { templatePlaceId: 95206881 },
    },
  );
  if (!result?.universeId || !result.rootPlaceId)
    throw new AppError('INVALID_RESPONSE', 'Check Creator Dashboard before retrying creation.');
  return { universeId: id(String(result.universeId)), placeId: id(String(result.rootPlaceId)) };
}
