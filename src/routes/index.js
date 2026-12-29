import { Router } from 'express';
import healthRoutes from './health.routes.js';
import photosRoutes from './photos.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/photos', photosRoutes);

// Phases 10–13 mount /auth, /retailer, /onboarding, /dashboard, /files, /products, /schemes, /loans, /tickets, /webhooks here

export default router;
