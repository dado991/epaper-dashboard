import type { FastifyInstance } from 'fastify';
import { geocodeCity, GeocodingUpstreamError, InvalidQueryError } from './service.js';

interface GeocodeQuery {
  q?: unknown;
}

/**
 * Registers the geocoding lookup route on the admin listener. The route is
 * session-protected like the rest of the admin API (it is registered after the
 * auth hook in `buildApp`). It proxies a free-text city search to Nominatim so
 * the widget config form can fill lat/lon without exposing the browser to the
 * upstream service's CORS/rate-limit/attribution constraints.
 */
export function registerGeocodingRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: GeocodeQuery }>('/api/geocode', async (request, reply) => {
    const q = request.query?.q;
    if (typeof q !== 'string' || q.trim().length === 0) {
      return reply.code(400).send({ error: 'q query parameter is required' });
    }

    try {
      const results = await geocodeCity(q);
      return reply.code(200).send({ results });
    } catch (error) {
      if (error instanceof InvalidQueryError) {
        return reply.code(400).send({ error: error.message });
      }
      if (error instanceof GeocodingUpstreamError) {
        // 502: the failure is upstream (Nominatim), not the client's request.
        request.log.warn({ err: error }, 'geocoding upstream failure');
        return reply.code(502).send({ error: 'geocoding service is unavailable' });
      }
      throw error;
    }
  });
}
