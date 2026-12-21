import { z } from 'zod';

export const uuidSchema = z.string().uuid();
export const latSchema = z.number().min(-90).max(90);
export const lngSchema = z.number().min(-180).max(180);

export const coordsSchema = z.object({
  lat: latSchema,
  lng: lngSchema,
});

export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.unknown()),
    request_id: z.string(),
  }),
});
