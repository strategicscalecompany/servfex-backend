import { PrismaClient } from '@prisma/client';
import { env } from '../src/config/env';
import { ensureMongoSparseUniqueIndexes } from '../src/config/mongo-indexes';
import { parseSuperAdminEmails, superAdminDisplayName } from '../src/config/super-admins';

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 Starting ServFex Master Database Seeding...');

  await ensureMongoSparseUniqueIndexes();

  // 1. Seed Super Admins (firebaseUid auto-binds on first verified Google Sign-In)
  const adminFirebaseUid = process.env.SUPER_ADMIN_FIREBASE_UID?.trim() || null;
  const primaryAdminEmail = env.SUPER_ADMIN_EMAIL.toLowerCase().trim();

  for (const adminEmail of parseSuperAdminEmails()) {
    const bindUid = adminEmail === primaryAdminEmail ? adminFirebaseUid : null;
    const superAdmin = await prisma.user.upsert({
      where: { email: adminEmail },
      update: {
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
        isVerified: true,
        ...(bindUid ? { firebaseUid: bindUid } : {}),
        name: superAdminDisplayName(adminEmail),
      },
      create: {
        email: adminEmail,
        ...(bindUid ? { firebaseUid: bindUid } : {}),
        name: superAdminDisplayName(adminEmail),
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
        isVerified: true,
      },
    });

    if (bindUid) {
      console.log(`✅ Super Admin configured: ${superAdmin.email} (Bound to UID: ${bindUid})`);
    } else {
      console.log(`✅ Super Admin configured: ${superAdmin.email} (Ready for Google Sign-In auto-binding)`);
    }
  }

  // 2. Initial Platform Settings
  await prisma.platformSetting.upsert({
    where: { key: 'PLATFORM_GENERAL' },
    update: {},
    create: {
      key: 'PLATFORM_GENERAL',
      value: {
        platformName: 'ServFex',
        supportEmail: 'support@servfex.com',
        supportPhone: '+91 98765 43210',
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        maintenanceMode: false,
        customerRegistrationEnabled: true,
        vendorRegistrationEnabled: true,
      },
      description: 'General platform settings',
    },
  });

  await prisma.platformSetting.upsert({
    where: { key: 'PRICING_RULES' },
    update: {},
    create: {
      key: 'PRICING_RULES',
      value: {
        platformCommissionPercent: 15.0,
        baseTaxPercent: 18.0,
        minimumBookingFee: 199.0,
        cancellationFee: 50.0,
        extraChargesAllowed: true,
      },
      description: 'Pricing and commission rules',
    },
  });

  await prisma.appConfiguration.upsert({
    where: { key: 'MOBILE_APPS' },
    update: {},
    create: {
      key: 'MOBILE_APPS',
      value: {
        customer: {
          minimumVersion: '1.0.0',
          latestVersion: '1.2.0',
          forceUpdate: false,
          maintenanceMode: false,
        },
        vendor: {
          minimumVersion: '1.0.0',
          latestVersion: '1.1.0',
          forceUpdate: false,
          maintenanceMode: false,
        },
      },
      description: 'Mobile App version controls',
    },
  });

  // 3. Service Categories
  const categoriesData = [
    { name: 'Cleaning & Pest Control', slug: 'cleaning', icon: 'Sparkles', displayOrder: 1 },
    { name: 'AC & Appliance Repair', slug: 'appliances', icon: 'Wrench', displayOrder: 2 },
    { name: 'Electrician & Lighting', slug: 'electrical', icon: 'Zap', displayOrder: 3 },
    { name: 'Plumbing & Water Care', slug: 'plumbing', icon: 'Droplets', displayOrder: 4 },
    { name: 'Painting & Waterproofing', slug: 'painting', icon: 'Paintbrush', displayOrder: 5 },
  ];

  const categories: Record<string, any> = {};
  for (const cat of categoriesData) {
    categories[cat.slug] = await prisma.serviceCategory.upsert({
      where: { slug: cat.slug },
      update: {},
      create: {
        name: cat.name,
        slug: cat.slug,
        icon: cat.icon,
        displayOrder: cat.displayOrder,
        isActive: true,
      },
    });
  }
  console.log(`✅ Seeded ${Object.keys(categories).length} categories`);

  // 4. Services & Tiered Packages (catalog only — no test vendors/employees/bookings)
  await prisma.service.upsert({
    where: { slug: 'full-home-deep-cleaning' },
    update: {},
    create: {
      categoryId: categories['cleaning'].id,
      name: 'Full Home Deep Cleaning',
      slug: 'full-home-deep-cleaning',
      description: 'Intensive deep cleaning covering living rooms, kitchens, bathrooms, and balconies.',
      startingPrice: '1499.00',
      durationText: '3-4 hours',
      rating: 4.85,
      reviewCount: 38,
      iconName: 'Sparkles',
      isPopular: true,
      packages: {
        create: [
          {
            title: 'Essential Clean (1-2 BHK)',
            description: 'Vacuuming, mopping, kitchen degreasing, bathroom scrubbing.',
            price: '1499.00',
            durationMinutes: 180,
            features: ['Dry dusting & vacuuming', 'Wet mopping', 'Kitchen surface sanitize', 'Bathroom deep scrub'],
            isPopular: true,
          },
          {
            title: 'Premium Deep Clean (3-4 BHK)',
            description: 'Comprehensive sanitization with sofa shampooing and balcony jet wash.',
            price: '2899.00',
            durationMinutes: 240,
            features: ['Everything in Essential', 'Sofa & carpet shampoo', 'High-pressure balcony jet wash', 'Appliance exterior shine'],
            isPopular: false,
          },
        ],
      },
    },
  });

  await prisma.service.upsert({
    where: { slug: 'split-ac-regular-service' },
    update: {},
    create: {
      categoryId: categories['appliances'].id,
      name: 'Split AC Deep Foam Jet Service',
      slug: 'split-ac-regular-service',
      description: 'Foam jet cleaning of filters, cooling coils, drain tray and outdoor unit inspection.',
      startingPrice: '699.00',
      durationText: '45 mins',
      rating: 4.9,
      reviewCount: 94,
      iconName: 'Wind',
      isPopular: true,
      packages: {
        create: [
          {
            title: 'Single AC Power Foam Clean',
            description: 'Anti-bacterial foam cleaning for 1 split AC indoor and outdoor unit.',
            price: '699.00',
            durationMinutes: 45,
            features: ['Foam-jet coil spray', 'Drain pipe flushing', 'Gas pressure diagnosis'],
            isPopular: true,
          },
          {
            title: 'Double AC Power Saver Pack',
            description: 'Complete servicing for two AC units with filter sanitization.',
            price: '1299.00',
            durationMinutes: 90,
            features: ['2 AC units complete service', 'Indoor & outdoor jet cleaning', 'Free thermostat calibration'],
            isPopular: false,
          },
        ],
      },
    },
  });

  await prisma.service.upsert({
    where: { slug: 'tap-drain-repair' },
    update: {},
    create: {
      categoryId: categories['plumbing'].id,
      name: 'Tap, Pipe & Drain Repair',
      slug: 'tap-drain-repair',
      description: 'Leakage fixing, tap replacement, pipe repair, and drain unclogging.',
      startingPrice: '349.00',
      durationText: '30-60 mins',
      rating: 4.75,
      reviewCount: 52,
      iconName: 'Droplet',
      isPopular: false,
      packages: {
        create: [
          {
            title: 'Standard Repair Visit',
            description: 'Inspection and minor repair of 1-2 plumbing fixtures.',
            price: '349.00',
            durationMinutes: 45,
            features: ['Fault detection', 'Leakage sealant application', 'Hardware installation'],
            isPopular: true,
          },
        ],
      },
    },
  });
  console.log(`✅ Seeded services and packages`);

  const seededPrimaryAdmin = await prisma.user.findUnique({
    where: { email: primaryAdminEmail },
    select: { id: true },
  });

  if (seededPrimaryAdmin) {
    await prisma.auditLog.create({
      data: {
        superAdminId: seededPrimaryAdmin.id,
        action: 'SYSTEM_INITIALIZATION',
        entityType: 'System',
        entityId: 'ROOT',
        after: { status: 'INITIALIZED', env: env.NODE_ENV },
        reason: 'Database initialized and seeded with master schema (admins + catalog only)',
        ipAddress: '127.0.0.1',
        userAgent: 'ServFex-Seeder/1.0',
      },
    });
  }

  console.log('🎉 Seeding successfully completed! (super admins + catalog only; no test vendors/employees)');
}

main()
  .catch((e) => {
    console.error('❌ Seeding error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
