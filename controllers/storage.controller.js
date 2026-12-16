const Storage = require('../models/Storage');
const catchAsyncErrors = require('../middlewares/catchAsyncErrors');
const ErrorHandler = require('../utils/errorHandler');
const paginate = require('../utils/paginate');
const { toStorageUnit, distanceKm } = require('../utils/units');
const { computeStorageAmount } = require('../utils/pricing');
const { thumbnailUrl } = require('../utils/cloudinaryUrl');
const { availableBetweenMany } = require('../utils/capacity');
const { validateImages, uploadImage, destroyImage } = require('../utils/imageUpload');

// B10 (redesign plan §7) — enrich a raw Storage doc with the fields the new
// fit-sorted search list needs: whether it fits the farmer's quantity,
// the estimated total for their quantity/duration, distance from origin
// (geo-search only) and a lightweight thumbnail instead of the raw upload.
// availableCapacity is what is free today, or over the searched dates when
// the search has them (`availableById`, from availableBetweenMany).
function enrichStorage(storage, { quantity, quantityUnit, durationDays, originCoords, availableById }) {
  const plain = storage.toObject ? storage.toObject() : storage;
  const available = availableById?.has(String(plain._id))
    ? availableById.get(String(plain._id))
    : Math.max(0, (plain.capacity || 0) - (plain.reservedCapacity || 0));

  let fits = null;
  if (quantity) {
    const converted = toStorageUnit(quantity, quantityUnit, plain.capacityUnit);
    fits = converted !== null ? converted <= available : null;
  }

  let estimatedCost = null;
  if (quantity && durationDays && plain.costPerKgPerDay) {
    estimatedCost = computeStorageAmount({
      quantity,
      quantityUnit,
      capacityUnit: plain.capacityUnit,
      costPerKgPerDay: plain.costPerKgPerDay,
      days: durationDays,
    });
  }

  let distKm = null;
  if (originCoords && plain.gpsCoordinates?.coordinates?.length === 2) {
    distKm = Math.round(distanceKm(originCoords, plain.gpsCoordinates.coordinates) * 10) / 10;
  }

  const firstPhoto = plain.photos?.[0];
  const thumb = firstPhoto?.public_id ? thumbnailUrl(firstPhoto.public_id) : firstPhoto?.url || null;

  return {
    ...plain,
    availableCapacity: available,
    fits,
    estimatedCost,
    distanceKm: distKm,
    thumbnailUrl: thumb,
  };
}

// Helper: upload files to Cloudinary and return { public_id, url } objects
async function uploadPhotos(files) {
  const results = [];
  for (const file of files) {
    results.push(await uploadImage(file, { folder: 'storages' }));
  }
  return results;
}

// Helper: delete photos from Cloudinary
async function destroyPhotos(photos) {
  for (const photo of photos) {
    await destroyImage(photo.public_id);
  }
}

// Create new storage
exports.createStorage = catchAsyncErrors(async (req, res, next) => {
  // Agent proxy: allow creating on behalf of an owner
  let ownerId = req.user.id;
  if (req.user.roles.includes('AGENT') && req.body.ownerId) {
    const User = require('../models/User');
    const owner = await User.findById(req.body.ownerId);
    if (!owner || !owner.roles.includes('PROPRIETAIRE')) {
      return next(new ErrorHandler('Invalid owner specified', 400));
    }
    ownerId = req.body.ownerId;
  }

  const storageData = { ...req.body, owner: ownerId, createdBy: req.user.id };

  // Photo upload
  if (req.files && req.files.photos) {
    const files = req.files.photos;
    const fileList = Array.isArray(files) ? files : [files];
    if (fileList.length > 6) {
      return next(new ErrorHandler('Maximum 6 photos allowed', 400));
    }
    const invalid = validateImages(fileList);
    if (invalid) return next(invalid);
    storageData.photos = await uploadPhotos(fileList);
  }

  const storage = await Storage.create(storageData);
  res.status(201).json({ success: true, data: storage });
});

// Get all storages (admin — no availability filter)
exports.getAllStorages = catchAsyncErrors(async (req, res, next) => {
  const { page, limit } = req.query;
  const result = await paginate(Storage, {}, page, limit, 'owner', { createdAt: -1 });
  res.status(200).json({ success: true, ...result });
});

// Get storages for current owner (all statuses)
exports.getMyStorages = catchAsyncErrors(async (req, res, next) => {
  const { page, limit } = req.query;
  const result = await paginate(Storage, { owner: req.user.id }, page, limit, '', { createdAt: -1 });
  res.status(200).json({ success: true, ...result });
});

// Get storage by ID (S3-BE-06: includes avg rating)
exports.getStorageById = catchAsyncErrors(async (req, res, next) => {
  const storage = await Storage.findById(req.params.id).populate('owner', 'name email phone');
  if (!storage) return next(new ErrorHandler('Storage not found', 404));

  const Review = require('../models/Review');
  const mongoose = require('mongoose');
  const ratingResult = await Review.aggregate([
    {
      $match: {
        targetType: 'STORAGE',
        targetId: new mongoose.Types.ObjectId(req.params.id),
        isVisible: true
      }
    },
    { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } }
  ]);

  const plain = storage.toJSON();
  plain.averageRating = ratingResult.length ? Math.round(ratingResult[0].avg * 10) / 10 : 0;
  plain.reviewCount = ratingResult.length ? ratingResult[0].count : 0;

  res.status(200).json({ success: true, data: plain });
});

// Update storage
exports.updateStorage = catchAsyncErrors(async (req, res, next) => {
  let storage = await Storage.findById(req.params.id);
  if (!storage) return next(new ErrorHandler('Storage not found', 404));

  if (!req.user.roles.includes('ADMIN') && storage.owner?.toString() !== req.user.id) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  // Express 5 leaves req.body undefined for a multipart request carrying only
  // a file (edit page's photo upload) — never write onto it directly.
  const updates = { ...(req.body || {}) };

  // Photo upload — append to existing photos, enforce 6-photo limit
  if (req.files && req.files.photos) {
    const files = req.files.photos;
    const fileList = Array.isArray(files) ? files : [files];
    const existingCount = storage.photos ? storage.photos.length : 0;
    if (existingCount + fileList.length > 6) {
      return next(new ErrorHandler(`Maximum 6 photos allowed. Storage already has ${existingCount}.`, 400));
    }
    const invalid = validateImages(fileList);
    if (invalid) return next(invalid);
    const newPhotos = await uploadPhotos(fileList);
    updates.photos = [...(storage.photos || []), ...newPhotos];
  }

  storage = await Storage.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
  res.status(200).json({ success: true, data: storage });
});

// Delete storage (admin only — cleans up Cloudinary photos)
exports.deleteStorage = catchAsyncErrors(async (req, res, next) => {
  const storage = await Storage.findById(req.params.id);
  if (!storage) return next(new ErrorHandler('Storage not found', 404));

  if (!req.user.roles.includes('ADMIN') && storage.owner?.toString() !== req.user.id) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  if (storage.photos && storage.photos.length > 0) {
    await destroyPhotos(storage.photos);
  }

  await Storage.findByIdAndDelete(req.params.id);
  res.status(200).json({ success: true, message: 'Storage deleted successfully' });
});

// Delete a specific photo from a storage
exports.deleteStoragePhoto = catchAsyncErrors(async (req, res, next) => {
  const storage = await Storage.findById(req.params.id);
  if (!storage) return next(new ErrorHandler('Storage not found', 404));

  if (!req.user.roles.includes('ADMIN') && storage.owner?.toString() !== req.user.id) {
    return next(new ErrorHandler('Forbidden', 403));
  }

  const { publicId } = req.body;
  const photo = storage.photos.find(p => p.public_id === publicId);
  if (!photo) return next(new ErrorHandler('Photo not found', 404));

  await destroyImage(publicId);
  storage.photos = storage.photos.filter(p => p.public_id !== publicId);
  await storage.save();

  res.status(200).json({ success: true, data: storage });
});

exports.getStorageByOwner = catchAsyncErrors(async (req, res, next) => {
  const storages = await Storage.find({ owner: req.params.id });
  res.status(200).json({ success: true, data: storages, count: storages.length });
});

// S2-BE-05: Admin adjust reserved capacity manually
exports.adjustCapacity = catchAsyncErrors(async (req, res, next) => {
  const { reservedCapacity } = req.body;

  if (reservedCapacity === undefined || reservedCapacity < 0) {
    return next(new ErrorHandler('reservedCapacity must be a non-negative number', 400));
  }

  const storage = await Storage.findById(req.params.id);
  if (!storage) return next(new ErrorHandler('Storage not found', 404));

  if (reservedCapacity > storage.capacity) {
    return next(new ErrorHandler(`reservedCapacity (${reservedCapacity}) cannot exceed total capacity (${storage.capacity})`, 400));
  }

  storage.reservedCapacity = reservedCapacity;
  await storage.save();

  res.status(200).json({ success: true, data: storage, message: 'Capacity adjusted successfully' });
});

exports.getStorageByStatus = catchAsyncErrors(async (req, res, next) => {
  const storages = await Storage.find({ isAvailable: req.params.status });
  res.status(200).json({ success: true, data: storages, count: storages.length });
});

// Search storages — geo-search, advanced filters, availability, pagination (BE-009, BE-010, BE-011, BE-034)
exports.searchStorages = catchAsyncErrors(async (req, res, next) => {
  const {
    location, productType, from, to,
    lat, lng, maxDistance,
    storageType, minPrice, maxPrice, facilities, minCapacity,
    quantity, unit,
    page, limit
  } = req.query;
  // sortByDistance=true: lat/lng only rank results (nearest first, storages
  // without GPS last) instead of filtering by radius — used by the booking
  // wizard so storages without coordinates or farther away still show.
  const sortByDistance = req.query.sortByDistance === 'true';

  const query = { isAvailable: true };

  // Geo-search (BE-009): takes priority over text location
  if (lat && lng && !sortByDistance) {
    const distanceMeters = (parseFloat(maxDistance) || 50) * 1000;
    query.gpsCoordinates = {
      $near: {
        $geometry: { type: 'Point', coordinates: [parseFloat(lng), parseFloat(lat)] },
        $maxDistance: distanceMeters
      }
    };
  } else if (location) {
    // Fallback text search on location string or address fields
    query.$or = [
      { location: { $regex: location, $options: 'i' } },
      { 'address.city': { $regex: location, $options: 'i' } },
      { 'address.region': { $regex: location, $options: 'i' } }
    ];
  }

  // Date availability
  if (from && to) {
    query.availableFrom = { $lte: new Date(from) };
    query.availableTo = { $gte: new Date(to) };
  }

  // Advanced filters (BE-010)
  if (storageType) query.storageType = storageType;
  // B10 — match the structured acceptedProducts list (owner-declared) or,
  // for storages that predate it, a substring hit on the legacy free-text
  // productType field (e.g. "Céréales (mil, maïs, sorgho)" for "Maïs").
  if (productType) {
    query.$and = (query.$and || []).concat({
      $or: [
        { acceptedProducts: productType },
        { productType: { $regex: productType, $options: 'i' } },
      ],
    });
  }
  if (minPrice || maxPrice) {
    query.costPerKgPerDay = {};
    if (minPrice) query.costPerKgPerDay.$gte = Number(minPrice);
    if (maxPrice) query.costPerKgPerDay.$lte = Number(maxPrice);
  }
  if (facilities) {
    query.facilities = { $all: facilities.split(',').map(f => f.trim()) };
  }
  if (minCapacity) {
    query.capacity = { $gte: Number(minCapacity) };
  }

  // B10 — enrichment context shared by both branches below.
  const enrichCtx = {
    quantity: quantity ? Number(quantity) : null,
    quantityUnit: unit || null,
    durationDays: from && to ? Math.max(1, Math.ceil((new Date(to) - new Date(from)) / 86400000)) : null,
    originCoords: lat && lng ? [parseFloat(lng), parseFloat(lat)] : null,
  };

  // With dates, "available" means over those dates (booked stays counted),
  // not today — one query for the whole page of results.
  const periodFrom = from ? new Date(from) : null;
  const periodTo = to ? new Date(to) : null;
  const periodAvailability = (storages) =>
    periodFrom && periodTo && periodFrom < periodTo && storages.length
      ? availableBetweenMany(storages, periodFrom, periodTo)
      : Promise.resolve(null);

  // When using $near, sort is applied by MongoDB automatically — skip paginate's sort
  if (sortByDistance && lat && lng) {
    const raw = await Storage.find(query)
      .populate('owner', 'name email')
      .limit(parseInt(limit, 10) || 100);
    const availableById = await periodAvailability(raw);
    const data = raw
      .map(s => enrichStorage(s, { ...enrichCtx, availableById }))
      .sort((a, b) => {
        if (a.fits !== b.fits) return a.fits ? -1 : 1;
        return (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
      });
    return res.status(200).json({ success: true, data, count: data.length });
  }

  const useGeo = !!(lat && lng);
  if (useGeo) {
    // $near doesn't work with .countDocuments+skip; do a plain find
    const raw = await Storage.find(query)
      .populate('owner', 'name email')
      .limit(parseInt(limit, 10) || 20);
    const availableById = await periodAvailability(raw);
    const data = raw
      .map(s => enrichStorage(s, { ...enrichCtx, availableById }))
      // Fit-sorted (redesign plan §5.1 step 3): storages that fit the
      // requested quantity first, then by distance (already the $near order
      // when no quantity was given, so this is a no-op in that case).
      .sort((a, b) => {
        if (a.fits !== b.fits) return a.fits ? -1 : 1;
        return (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
      });
    return res.status(200).json({ success: true, data, count: data.length });
  }

  const result = await paginate(Storage, query, page, limit, 'owner', { createdAt: -1 });
  const availableById = await periodAvailability(result.data);
  res.status(200).json({ success: true, ...result, data: result.data.map(s => enrichStorage(s, { ...enrichCtx, availableById })) });
});
