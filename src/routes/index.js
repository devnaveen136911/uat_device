import { Router } from 'express';
import healthRoutes from './health.routes.js';
import photosRoutes from './photos.routes.js';
import authRoutes from './auth.routes.js';
import retailerRoutes from './retailer.routes.js';
import dashboardRoutes from './dashboard.routes.js';
import filesRoutes from './files.routes.js';
import notificationsRoutes from './notifications.routes.js';
import { productsRouter, schemesRouter } from './products.routes.js';
import { geoRouter, ifscRouter, onboardingRouter } from './onboarding.routes.js';
import loansRoutes from './loans.routes.js';
import ticketsRoutes from './tickets.routes.js';
import webhooksRoutes from './webhooks.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/photos', photosRoutes);
router.use('/auth', authRoutes);
router.use('/retailer', retailerRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/files', filesRoutes);
router.use('/notifications', notificationsRoutes);
router.use('/products', productsRouter);
router.use('/schemes', schemesRouter);
router.use('/onboarding', onboardingRouter);
router.use('/ifsc', ifscRouter);
router.use('/geo', geoRouter);
router.use('/loans', loansRoutes);
router.use('/tickets', ticketsRoutes);
router.use('/webhooks', webhooksRoutes);

export default router;
