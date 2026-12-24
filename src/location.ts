import { z } from 'zod';

// Redis cannot store positions closer to the poles than this.
const MAX_LATITUDE = 85.05112878;

export const locationSchema = z.object({
  lat: z.number().min(-MAX_LATITUDE).max(MAX_LATITUDE),
  lng: z.number().min(-180).max(180),
});

export type Location = z.infer<typeof locationSchema>;
