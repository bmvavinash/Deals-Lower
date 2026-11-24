/**
 * Validates whether a price change is realistic and plausible.
 * Filters out EMI installment rates (e.g. ₹498 for a ₹47,490 TV), coupons, delivery fees, or scraping artifacts.
 */
function isPlausiblePriceChange(oldPrice, newPrice, mrp) {
  const prev = Number(oldPrice);
  const cur = Number(newPrice);
  const mrpVal = Number(mrp);

  if (isNaN(prev) || prev <= 0 || isNaN(cur) || cur <= 0) return false;

  // 1. Extreme price jump guard: A deal ending price increase is rarely more than 2.5x - 3.0x.
  if (cur / prev > 3.0) return false;

  // 2. High-value product guard: If current price or MRP is >= 5,000, previous price cannot be < 1,000
  const ref = Math.max(cur, !isNaN(mrpVal) ? mrpVal : 0);
  if (ref >= 5000 && prev < 1000) return false;
  if (ref >= 20000 && prev < 3000) return false;

  // 3. MRP percentage guard: If MRP is >= 2000, oldPrice must be at least 15% of MRP
  if (!isNaN(mrpVal) && mrpVal >= 2000 && (prev / mrpVal) < 0.15) return false;

  return true;
}

const admin = require('firebase-admin');
const constants = require('../../config/constants.js');
const config = require('../../config/config.js');
const { getModuleLogger } = require('../../logger/logger');
const { getISTTimestamp } = require('../../utils/commonUtils');

const logger = getModuleLogger('productDealsDB');

const dbname = constants.postingTypesConfig[constants.type].DB;
let DB_Name = config.DATABASE_CONFIG[`${dbname}_NAME`];
const filePath = config.DATABASE_CONFIG[`${dbname}_TOKEN_FILE`];

console.log(`Initializing Firebase with DB: ${DB_Name}, Token File: ${filePath}`);

const defaultApp = admin.apps.find(app => app.name === '[DEFAULT]');
if (!defaultApp) {
	let serviceAccount;
	if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
		try {
			serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
		} catch (e) {
			console.error("Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:", e.message);
		}
	}
	
	if (!serviceAccount) {
		try {
			serviceAccount = require(`${constants.pathToFile}/${filePath}.json`);
		} catch (e) {
			console.error(`Firebase credentials file not found at ${constants.pathToFile}/${filePath}.json and no FIREBASE_SERVICE_ACCOUNT_JSON env variable provided.`);
			// Missing credentials handled gracefully
			return;
		}
	}
	const dbUrl = DB_Name === 'lowerdealhub' 
		? `https://${DB_Name}-default-rtdb.asia-southeast1.firebasedatabase.app`
		: `https://${DB_Name}-default-rtdb.firebaseio.com`;
	admin.initializeApp({
		credential: admin.credential.cert(serviceAccount),
		databaseURL: dbUrl
	});
	console.log(`Firebase initialized successfully for ${DB_Name}`);
} else {
	console.log(`Firebase already initialized for ${DB_Name}`);
}

const db = admin.apps.length ? admin.database() : null;

function generateAmazonAffiliateUrl(url, productCode = null) {
    try {
        if (!url || typeof url !== 'string') return "";
        
        // Extract ASIN from URL if productCode not provided
        if (!productCode) {
            const asinMatch = url.match(/\/dp\/([A-Z0-9]{10})/i) || url.match(/\/gp\/product\/([A-Z0-9]{10})/i);
            productCode = asinMatch ? asinMatch[1] : null;
        }
        
        // If we have an ASIN, use the clean format
        if (productCode && /^[A-Z0-9]{10}$/i.test(productCode)) {
            return `https://www.amazon.in/dp/${productCode}?tag=dealshubglo0c-21`;
        }
        
        // Fallback: append tag to existing URL (for non-standard URLs)
        const hasQuery = url.includes('?');
        const hasTag = /[?&]tag=/.test(url);
        if (hasTag) {
            return url.replace(/([?&]tag=)[^&]*/i, '$1dealshubglo0c-21');
        }
        return url + (hasQuery ? '&' : '?') + 'tag=dealshubglo0c-21';
    } catch (_) {
        return url || "";
    }
}

function deriveStoreTypeFromUrl(url) {
    try {
        if (!url || typeof url !== 'string') return "";
        const host = new URL(url).hostname;
        if (/amazon\./i.test(host)) return 'Amazon';
        if (/flipkart\./i.test(host)) return 'Flipkart';
        if (/myntra\./i.test(host)) return 'Myntra';
        if (/ajio\./i.test(host)) return 'Ajio';
        return '';
    } catch (_) {
        return '';
    }
}

class ProductDealsDB {
	constructor() {
		this.productdealsRef = db.ref('productdeals'); // For bulk website updates
		this.dealsRef = db.ref('deals'); // For Telegram processing
		this.staticRef = db.ref('productdeals_static'); // For static categorization
		this.searchIndexRef = db.ref('search_index'); // For global search
		this.customSubcategoriesRef = db.ref('custom_subcategories'); // For dynamic custom subcategories
		this.ref = this.dealsRef; // Default to deals for backward compatibility
	}

	async bulkUpsertProducts(products, targetDb = 'deals') {
		let isIndexUpdated = false;
		try {
			if (!Array.isArray(products) || products.length === 0) {
				logger.warn('bulkUpsertProducts called with empty products array');
				return { status: 400, message: 'No products to upsert', count: 0, created: 0, updated: 0, failed: 0 };
			}

			const updates = {};
			const searchIndexUpdates = {};
			let createdCount = 0;
			let updatedCount = 0;
			let priceReducedCount = 0;
			let missedDealsCount = 0;
			const now = getISTTimestamp();
			
			const targetRef = targetDb === 'productdeals' ? this.productdealsRef : (targetDb === 'productdeals_static' ? this.staticRef : this.dealsRef);
			// Only fetch the existing records for the products we are updating to avoid downloading the entire node
			const existingRecords = {};
			const fetchPromises = products.map(async (product, index) => {
				const key = product.productCode || product.id || product.asin || product.title || '';
				const safeKey = String(key).replace(/[.#$/\[\]]/g, '_');
				if (safeKey) {
					try {
						// Stagger the requests to spread network load
						await new Promise(resolve => setTimeout(resolve, index * 60));
						
						// Implement a 10-second timeout per read to avoid hanging on network lag
						let timeoutId;
						const readPromise = targetRef.child(safeKey).once('value');
						const timeoutPromise = new Promise((_, reject) => {
							timeoutId = setTimeout(() => reject(new Error('TIMEOUT')), 10000);
						});
						const snapshot = await Promise.race([readPromise, timeoutPromise]);
						clearTimeout(timeoutId);
						
						const val = snapshot.val();
						if (val) {
							existingRecords[safeKey] = val;
						} else {
							// Also check alternative ref (dealsRef vs productdealsRef) so previous price is reliably found
							const altRef = targetDb === 'productdeals' ? this.dealsRef : this.productdealsRef;
							try {
								const altSnap = await altRef.child(safeKey).once('value');
								const altVal = altSnap.val();
								if (altVal) existingRecords[safeKey] = altVal;
							} catch (_) {}
						}
					} catch (e) {
						logger.warn('Failed to fetch existing record for key (timed out or connection error)', { safeKey, error: e.message });
					}
				}
			});
			await Promise.all(fetchPromises);
			
			// Load favorites notification service (lazy load to avoid circular deps)
			let favoritesNotificationService = null;
			if (constants.notifications?.enableFavoritesService) {
				try {
					favoritesNotificationService = require('../../services/favoritesBasedNotificationService').favoritesNotificationService;
				} catch (e) {
					logger.debug('Favorites notification service not available', { error: e.message });
				}
			}

			for (const product of products) {
				const key = product.productCode || product.id || product.asin || product.title || Math.random().toString(36).slice(2);
				const safeKey = String(key).replace(/[.#$/\[\]]/g, '_');
				
				// Check if this is a new record or update
				const isNewRecord = !existingRecords[safeKey];
				const existingProduct = existingRecords[safeKey];
				
				if (isNewRecord) {
					createdCount++;
				} else {
					updatedCount++;
					
					// Check for price drops and notify favorited users (async, non-blocking)
					if (favoritesNotificationService && product.productCode && product.price && existingProduct?.price) {
						favoritesNotificationService.checkPriceDrops(
							product.productCode,
							product.price,
							existingProduct.price
						).catch(err => {
							logger.debug('Price drop check failed (non-fatal)', { productCode: product.productCode, error: err.message });
						});
					}

					// Check for stock status changes and notify favorited users (async, non-blocking)
					if (favoritesNotificationService && product.productCode) {
						favoritesNotificationService.checkStockStatusChanges(
							product.productCode,
							product,
							existingProduct
						).catch(err => {
							logger.debug('Stock status change check failed (non-fatal)', { productCode: product.productCode, error: err.message });
						});
					}
				}
				
				// Check for new deals on favorited products (async, non-blocking)
				if (favoritesNotificationService && product.productCode && (product.discount || product.isHotDeal)) {
					favoritesNotificationService.checkNewDeals(product.productCode, product).catch(err => {
						logger.debug('New deal check failed (non-fatal)', { productCode: product.productCode, error: err.message });
					});
				}
				
				// Ensure all required attributes are present with defaults
				const normalized = {
					// Basic product info
					brand: product.brand || "",
					title: product.title || "",
					shortText: product.shortText || product.title || "",
					urltext: product.urltext || product.title || "",
					productText: product.productText || product.title || "",
					
					// Pricing
					price: product.price || product.discountedPrice || "",
					mrp: product.mrp || product.originalPrice || "",
					discount: product.discount || product.discountPercentage || "",
					offerPrice: product.offerPrice || product.price || product.discountedPrice || "",
					
					// Ratings
					rating: product.rating || "",
					ratingsCount: product.ratingsCount || "",
					reviewsCount: product.reviewsCount || "",
					
					// URLs and images
					productUrl: product.productUrl || "",
					photo: product.photo || product.productImage || "",
					images: product.images || [product.photo || product.productImage || ""].filter(Boolean),
					
					// Product identification
					productCode: product.productCode || product.id || product.asin || "",
					asin: product.asin || "",
					id: product.id || product.productCode || product.asin || "",
					idlen: product.idlen || product.id || product.productCode || product.asin || "",
					idlength: product.idlength || product.id || product.productCode || product.asin || "",
					
					// Category and classification
					category: product.category || {
						c1: "",
						c2: "",
						c3: "",
						c4: "",
						c5: "",
						mainCategory: ""
					},
					// Hierarchical category fields
					hierarchicalCategory: product.hierarchicalCategory || {
						mainCategory: "",
						subcategory: "",
						style: "",
						hierarchicalKey: ""
					},
					// Separate category attributes for API queries
					categoryLevel1: product.categoryLevel1 || "",
					categoryLevel2: product.categoryLevel2 || "",
					categoryLevel3: product.categoryLevel3 || "",
					subcategory1: product.subcategory1 || "",
					subcategory2: product.subcategory2 || "",
					productCategory: product.productCategory || "",
					productSubcategory: product.productSubcategory || "",
					productStyle: product.productStyle || "",
					categoryPath: product.categoryPath || [],
					categoryDepth: product.categoryDepth || 0,
					// Bulk-category keys
					categoryKey: product.categoryKey || "",
					// categoryGroup: Primary attribute for database queries (REQUIRED)
					// Must match exact values: electronics, fashion, home-kitchen, sports-fitness, etc.
					// Format: lowercase, hyphenated (e.g., "home-kitchen", "beauty-personal-care")
					categoryGroup: (() => {
						// Helper function to normalize category names to categoryGroup format
						const normalizeCategoryGroup = (catName) => {
							if (!catName || typeof catName !== 'string') return '';
							return catName.toLowerCase()
								.replace(/\s+/g, '-')           // Replace spaces with hyphens
								.replace(/&/g, '')              // Remove ampersands
								.replace(/[^a-z0-9-]/g, '')     // Remove special chars except hyphens
								.replace(/-+/g, '-')            // Replace multiple hyphens with single
								.replace(/^-|-$/g, '');         // Remove leading/trailing hyphens
						};
						
						// Helper function to map display names to standard categoryGroup values
						const mapToStandardCategoryGroup = (catName) => {
							if (!catName) return '';
							const normalized = normalizeCategoryGroup(catName);
							
							// Map common variations to standard categoryGroup values
							const categoryMappings = {
								// Home & Kitchen variations
								'home-garden': 'home-kitchen',
								'home-kitchen': 'home-kitchen',
								'homeandgarden': 'home-kitchen',
								'homeandkitchen': 'home-kitchen',
								// Beauty & Personal Care variations
								'beauty-personal-care': 'beauty-personal-care',
								'beautypersonalcare': 'beauty-personal-care',
								'beauty': 'beauty-personal-care',
								'personal-care': 'beauty-personal-care',
								// Sports & Fitness variations
								'sports-fitness': 'sports-fitness',
								'sportsfitness': 'sports-fitness',
								'sports': 'sports-fitness',
								'fitness': 'sports-fitness',
								// Books & Stationery variations
								'books-stationery': 'books-stationery',
								'booksstationery': 'books-stationery',
								'books': 'books-stationery',
								'stationery': 'books-stationery',
								// Baby & Kids variations
								'baby-kids': 'baby-kids',
								'bab kids': 'baby-kids',
								'baby': 'baby-kids',
								'kids': 'baby-kids',
								// Tools & Hardware variations
								'tools-hardware': 'tools-hardware',
								'toolshardware': 'tools-hardware',
								'tools': 'tools-hardware',
								'hardware': 'tools-hardware',
								// Music & Entertainment variations
								'music-entertainment': 'music-entertainment',
								'musicentertainment': 'music-entertainment',
								'music': 'music-entertainment',
								'entertainment': 'music-entertainment',
								// Pet Supplies variations
								'pet-supplies': 'pet-supplies',
								'petsupplies': 'pet-supplies',
								'pet': 'pet-supplies',
								// Standard categories
								'electronics': 'electronics',
								'fashion': 'fashion',
								'automotive': 'automotive',
								'grocery': 'grocery'
							};
							
							return categoryMappings[normalized] || normalized;
						};
						
						// 1. If categoryGroup is already set, check if it needs normalization
						if (product.categoryGroup && typeof product.categoryGroup === 'string') {
							const current = product.categoryGroup.toLowerCase().trim();
							// Check if it's already in correct format (contains hyphen or is a standard value)
							if (current && (current.includes('-') || ['electronics', 'fashion', 'grocery', 'automotive', 'home-kitchen', 'beauty-personal-care', 'sports-fitness', 'books-stationery', 'baby-kids', 'tools-hardware', 'music-entertainment', 'pet-supplies'].includes(current))) {
								return current;
							}
							// If not in correct format, try to map it
							return mapToStandardCategoryGroup(current);
						}
						
						// 2. Extract from categoryKey (format: platform_category) - This is the most reliable source
						if (product.categoryKey && typeof product.categoryKey === 'string' && product.categoryKey.includes('_')) {
							const categoryFromKey = product.categoryKey.split('_').pop() || '';
							if (categoryFromKey) {
								const normalized = categoryFromKey.toLowerCase().trim();
								// categoryKey should already be in correct format (e.g., "home-kitchen")
								if (normalized && (normalized.includes('-') || ['electronics', 'fashion', 'grocery', 'automotive'].includes(normalized))) {
									return normalized;
								}
								// If not, try to map it
								return mapToStandardCategoryGroup(normalized);
							}
						}
						
						// 3. Fallback: normalize from mainCategory/hierarchicalCategory
						const mainCategory = product.productCategory || product.categoryLevel1 || product.hierarchicalCategory?.mainCategory || product.category?.mainCategory || '';
						if (mainCategory) {
							return mapToStandardCategoryGroup(mainCategory);
						}
						
						return '';
					})(),
					productType: product.productType || "Website",
					
					// Product details
					color: product.color || "",
					materialCare: product.materialCare || "",
					seller: product.seller || "",
					sizeFit: product.sizeFit || "",
					sizes: product.sizes || product.availableSizes || [],
					
					// Deal and offer status
					isDeal: product.isDeal || false,
					isOffer: product.isOffer || false,
					isOutOfStock: product.isOutOfStock || false,
					isDisplay: true, // Always true for all records
					
					// Deal information
					deal: product.deal || "",
					limitedTimeDeal: product.limitedTimeDeal || "",
					dealProgress: product.dealProgress || "",
					timer: product.timer || "",
					
					// Coupon and offers
					coupon: product.coupon || product.couponAmount || "",
					couponAmount: product.couponAmount || "",
					extraOffers: product.extraOffers || "",
					promoInfo: product.promoInfo || [""],
					offers: product.offers || [{
						content: "Price",
						emi: "non-emi",
						type: ""
					}],
					
					// Links
					links: (() => {
						const existing = product.links || {};
						const isAmazon = (product.storeType || '').toLowerCase() === 'amazon' || /amazon\./i.test(product.productUrl || '');
						
						let derivedAvinashbmv = existing.avinashbmv || "";
						
						// Fix avinashbmv based on platform
						if (isAmazon) {
							// For Amazon: use clean affiliate URL with productCode
							if (product.productCode) {
								derivedAvinashbmv = `https://www.amazon.in/dp/${product.productCode}?tag=dealshubglo0c-21`;
							} else if (product.productUrl) {
								// Extract ASIN from URL if productCode not available
								const asinMatch = product.productUrl.match(/\/dp\/([A-Z0-9]{10})/i) || product.productUrl.match(/\/gp\/product\/([A-Z0-9]{10})/i);
								if (asinMatch && asinMatch[1]) {
									derivedAvinashbmv = `https://www.amazon.in/dp/${asinMatch[1]}?tag=dealshubglo0c-21`;
								} else {
									// Fallback to generateAmazonAffiliateUrl
									derivedAvinashbmv = generateAmazonAffiliateUrl(product.productUrl);
								}
							}
						} else {
							// For non-Amazon: use inrdeals.com URL if avinashbmv is empty or doesn't have extrape/inrdeals
							if (product.productUrl && !derivedAvinashbmv) {
								derivedAvinashbmv = `https://inrdeals.com/avi646476329/${product.productUrl}`;
							}
						}
						
						return {
							avinashbmv: derivedAvinashbmv,
							avinashbmvINR: ""
						};
					})(),
					
					// Store information
					storeType: product.storeType || deriveStoreTypeFromUrl(product.productUrl),
					
					// Timestamps
					creationTimestamp: isNewRecord ? now : (existingRecords[safeKey]?.creationTimestamp || now),
					updateTimestamp: now,
					date: product.date || now.slice(0, 10),
					datetime: product.datetime || new Date().getTime(),
					updatedatetime: new Date().getTime(),
					updatedAt: now,
					
					dealName: product.dealName || "",
					sourceUrl: product.sourceUrl || "",
					matchId: product.matchId || "",
					
					// Slot deals and sale attributes
					dealSlot: product.dealSlot || "",
					dealDate: product.dealDate || "",
					dealSlotKey: product.dealSlotKey || "",
					isSlotDeal: product.isSlotDeal || false,
					dealLabel: product.dealLabel || "",
					dealExpiresAt: product.dealExpiresAt || "",
					saleName: product.saleName || "",
					
					// Extracted attributes
					attributes: product.attributes || null
				};

				// Whitelist and preserve specifications and parsed specification fields
				const customSpecFields = [
					'specifications', 'productTable', 'processor', 'ram', 'storage', 
					'storageType', 'screenSize', 'starRating', 'capacity', 'acType', 
					'resolution', 'processorBrand', 'refreshRate', 'fridgeType', 'modelNumber'
				];
				for (const field of customSpecFields) {
					if (product[field] !== undefined) {
						normalized[field] = product[field];
					}
				}

				if (!isNewRecord && existingProduct) {
					const oldPrice = parseFloat(String(existingProduct.price || existingProduct.dealPrice || '').replace(/[^0-9.]/g, '')) || 0;
					const newPrice = parseFloat(String(normalized.price || '').replace(/[^0-9.]/g, '')) || 0;
					const mrp = parseFloat(String(normalized.mrp || existingProduct.mrp || '').replace(/[^0-9.]/g, '')) || 0;

					if (oldPrice > 0 && newPrice > 0 && Math.abs(oldPrice - newPrice) >= 1) {
						if (newPrice > oldPrice) {
							if (isPlausiblePriceChange(oldPrice, newPrice, mrp)) {
								// Price Increased -> Valid Missed Deal
								normalized.isMissedDeal = true;
								normalized.isExpired = true;
								normalized.dealStatus = 'missed';
								normalized.dealBadge = 'Missed Deal';
								normalized.previousPrice = oldPrice;
								normalized.dealPrice = existingProduct.dealPrice || oldPrice;
								normalized.currentPrice = newPrice;
								normalized.missedSavings = Math.round(newPrice - oldPrice);
								normalized.isPriceDrop = false;
								missedDealsCount++;
								logger.info('Detected price increase (Missed Deal): ' + safeKey, { oldPrice, newPrice, missedSavings: normalized.missedSavings });
							} else {
								// Implausible price jump (e.g. EMI installment or corrupted legacy price) -> Cleanly reset
								logger.warn('Ignored implausible price increase (glitch/EMI artifact) for missed deal: ' + safeKey, { oldPrice, newPrice, mrp });
								normalized.isMissedDeal = false;
								normalized.isExpired = false;
								normalized.dealStatus = 'active';
								normalized.dealBadge = null;
								normalized.previousPrice = null;
								normalized.dealPrice = null;
								normalized.missedSavings = null;
								normalized.currentPrice = newPrice;
								normalized.isPriceDrop = false;
							}
						} else if (newPrice < oldPrice) {
							// Price Reduced -> Price Reduced / Price Drop
							normalized.isPriceDrop = true;
							normalized.isMissedDeal = false;
							normalized.isExpired = false;
							normalized.dealStatus = 'active';
							normalized.dealBadge = 'Price Reduced';
							normalized.previousPrice = oldPrice;
							normalized.currentPrice = newPrice;
							normalized.price = newPrice;
							normalized.offerPrice = newPrice;
							normalized.priceDropAmount = Math.round(oldPrice - newPrice);
							normalized.priceDropPercent = Math.round(((oldPrice - newPrice) / oldPrice) * 100);
							priceReducedCount++;
							logger.info('Detected price decrease (Price Reduced): ' + safeKey, { oldPrice, newPrice, priceDropAmount: normalized.priceDropAmount, priceDropPercent: normalized.priceDropPercent });
						}
					} else {
						if (existingProduct.isMissedDeal) normalized.isMissedDeal = existingProduct.isMissedDeal;
						if (existingProduct.isPriceDrop) normalized.isPriceDrop = existingProduct.isPriceDrop;
						if (existingProduct.dealBadge) normalized.dealBadge = existingProduct.dealBadge;
						if (existingProduct.dealStatus) normalized.dealStatus = existingProduct.dealStatus;
						if (existingProduct.previousPrice) normalized.previousPrice = existingProduct.previousPrice;
						if (existingProduct.missedSavings) normalized.missedSavings = existingProduct.missedSavings;
						if (existingProduct.priceDropAmount) normalized.priceDropAmount = existingProduct.priceDropAmount;
						if (existingProduct.priceDropPercent) normalized.priceDropPercent = existingProduct.priceDropPercent;
						if (existingProduct.dealPrice) normalized.dealPrice = existingProduct.dealPrice;
					}
				}
				
				updates[safeKey] = normalized;
				
				searchIndexUpdates[safeKey] = {
					t: normalized.title ? String(normalized.title).toLowerCase() : "",
					b: normalized.brand ? String(normalized.brand).toLowerCase() : "",
					c: normalized.categoryGroup || "",
					s: normalized.storeType || "",
					p: normalized.price || ""
				};
			}

			await targetRef.update(updates);
			
			if (Object.keys(searchIndexUpdates).length > 0) {
				try {
					await this.searchIndexRef.update(searchIndexUpdates);
					isIndexUpdated = true;
					
					// Trigger Cloudflare R2 upload in background post-bulk upsert
					try {
						const { uploadSearchIndexToR2 } = require('../../scripts/uploadSearchIndexToR2');
						uploadSearchIndexToR2().catch(() => {});
					} catch (r2Err) {
						logger.warn('Failed to require uploadSearchIndexToR2 in bulkUpsert', { error: r2Err.message });
					}
				} catch (searchErr) {
					logger.error('Failed to update search index', { error: searchErr.message });
				}
			}
			
			const totalCount = Object.keys(updates).length;
			const failedCount = products.length - totalCount;
			
			logger.info(`Bulk upsert completed to ${targetDb}: ${totalCount} products (${createdCount} created, ${updatedCount} updated, ${failedCount} failed)`);
			return { 
				status: 200, 
				message: `Bulk upsert successful to ${targetDb}`, 
				count: totalCount,
				created: createdCount,
				updated: updatedCount,
				failed: failedCount,
				priceReducedCount,
				missedDealsCount
			};
		} catch (error) {
			logger.error('bulkUpsertProducts error', { error: error.message, stack: error.stack });
			return { 
				status: 500, 
				message: error.message,
				count: 0,
				created: 0,
				updated: 0,
				failed: products.length
			};
		} finally {
			if (isIndexUpdated) {
				try {
					const { uploadSearchIndexToR2 } = require('../../scripts/uploadSearchIndexToR2');
					await uploadSearchIndexToR2().catch(err => logger.error('Cloudflare R2 index upload failed (background finally)', { error: err.message }));
				} catch (r2Err) {
					logger.warn('Could not load Cloudflare R2 upload script in finally', { error: r2Err.message });
				}
			}
		}
	}

	// Method to update existing records with new attributes
	async updateExistingRecordsWithNewAttributes() {
		try {
			logger.info('Starting to update existing records with new attributes...');
			
			// Get all existing records
			const snapshot = await this.ref.once('value');
			const existingRecords = snapshot.val();
			
			if (!existingRecords) {
				logger.info('No existing records found to update');
				return { status: 200, message: 'No existing records to update', count: 0 };
			}

			const updates = {};
			const now = getISTTimestamp();
			
			Object.entries(existingRecords).forEach(([key, record]) => {
				// Add missing attributes with defaults
				const updatedRecord = {
					...record,
					// Ensure isDisplay is always true
					isDisplay: true,
					
					// Add missing attributes if they don't exist
					shortText: record.shortText || record.title || "",
					urltext: record.urltext || record.title || "",
					productText: record.productText || record.title || "",
					offerPrice: record.offerPrice || record.price || "",
					
					// Ensure category structure exists
					category: record.category || {
						c1: "",
						c2: "",
						c3: "",
						c4: "",
						c5: "",
						mainCategory: ""
					},
					
					// Ensure offers structure exists
					offers: record.offers || [{
						content: "Price",
						emi: "non-emi",
						type: ""
					}],
					
					// Ensure links structure exists and fix Amazon INR link
					links: (() => {
						const existing = record.links || {};
						const isAmazon = (record.storeType || '').toLowerCase() === 'amazon' || /amazon\./i.test(record.productUrl || '');
						const derivedAvinashbmv = isAmazon ? generateAmazonAffiliateUrl(record.productUrl || existing.avinashbmv || '') : (existing.avinashbmv || `https://inrdeals.com/avi646476329/${record.productUrl}`);
						return {
							avinashbmv: derivedAvinashbmv,
							avinashbmvINR: ""
						};
					})(),
					
					// Update timestamp
					updateTimestamp: now,
					updatedatetime: new Date().getTime(),
					updatedAt: now
				};
				
				updates[key] = updatedRecord;
			});

			await this.ref.update(updates);
			logger.info(`Updated ${Object.keys(updates).length} existing records with new attributes`);
			return { status: 200, message: 'Existing records updated successfully', count: Object.keys(updates).length };
		} catch (error) {
			logger.error('updateExistingRecordsWithNewAttributes error', { error: error.message, stack: error.stack });
			return { status: 500, message: error.message };
		}
	}

	async getProduct(productCode, targetDb = 'deals') {
		try {
			const targetRef = targetDb === 'productdeals' ? this.productdealsRef : (targetDb === 'productdeals_static' ? this.staticRef : this.dealsRef);
			const safeKey = String(productCode).replace(/[.#$/\[\]]/g, '_');
			const snapshot = await targetRef.child(safeKey).once('value');
			
			if (snapshot.exists()) {
				return snapshot.val();
			}
			
			// Fallback: search by productCode if key doesn't match
			const querySnapshot = await targetRef.orderByChild('productCode').equalTo(productCode).once('value');
			if (querySnapshot.exists()) {
				const products = querySnapshot.val();
				const keys = Object.keys(products);
				return products[keys[0]];
			}
			
			return null;
		} catch (error) {
			logger.error('getProduct error', { error: error.message });
			return null;
		}
	}

	// Method for individual product updates during idle time
	async updateIndividualProduct(productCode, updates, targetDb = 'deals') {
		try {
			const targetRef = targetDb === 'productdeals' ? this.productdealsRef : (targetDb === 'productdeals_static' ? this.staticRef : this.dealsRef);
			const safeKey = String(productCode).replace(/[.#$/\[\]]/g, '_');
			
			const updateData = {
				...updates,
				updateTimestamp: getISTTimestamp(),
				updatedatetime: new Date().getTime(),
				updatedAt: getISTTimestamp()
			};
			
			await targetRef.child(safeKey).update(updateData);
			
			if (targetDb === 'productdeals') {
				try {
					await this.staticRef.child(safeKey).update(updateData);
				} catch (staticErr) {
					logger.error('Failed to double-update productdeals_static', { productCode, error: staticErr.message });
				}
			}
			
			const searchUpdate = {};
			if (updates.title) searchUpdate.t = String(updates.title).toLowerCase();
			if (updates.brand) searchUpdate.b = String(updates.brand).toLowerCase();
			if (updates.categoryGroup) searchUpdate.c = updates.categoryGroup;
			if (updates.storeType) searchUpdate.s = updates.storeType;
			if (updates.price) searchUpdate.p = updates.price;
			
			if (Object.keys(searchUpdate).length > 0) {
				try {
					await this.searchIndexRef.child(safeKey).update(searchUpdate);
					
					// Trigger Cloudflare R2 upload in background
					try {
						const { uploadSearchIndexToR2 } = require('../../scripts/uploadSearchIndexToR2');
						uploadSearchIndexToR2().catch(() => {});
					} catch (r2Err) {}
				} catch (err) {}
			}
			
			logger.info(`Individual product updated in ${targetDb}`, { productCode: safeKey });
			return { status: 200, message: 'Product updated successfully' };
		} catch (error) {
			logger.error('updateIndividualProduct error', { productCode, error: error.message });
			return { status: 500, message: error.message };
		}
	}

	// Method to get products for idle processing
	async getProductsForIdleProcessing(targetDb = 'deals', limit = 10) {
		try {
			const targetRef = targetDb === 'productdeals' ? this.productdealsRef : (targetDb === 'productdeals_static' ? this.staticRef : this.dealsRef);
			const snapshot = await targetRef.orderByChild('updateTimestamp').limitToFirst(limit).once('value');
			const products = snapshot.val() || {};
			
			// Filter products that need enrichment (missing critical fields)
			const productsNeedingUpdate = Object.entries(products).filter(([key, product]) => {
				return !product.brand || !product.title || !product.description || !product.offers;
			});
			
			logger.info(`Found ${productsNeedingUpdate.length} products needing update in ${targetDb}`);
			return productsNeedingUpdate;
		} catch (error) {
			logger.error('getProductsForIdleProcessing error', { error: error.message });
			return [];
		}
	}

	// Method to get products with deal timers for expiry tracking
	async getProductsWithTimers(targetDb = 'deals') {
		try {
			const targetRef = targetDb === 'productdeals' ? this.productdealsRef : (targetDb === 'productdeals_static' ? this.staticRef : this.dealsRef);
			// Protected query with 5s timeout ceiling and limit to avoid socket hang on 150k unindexed nodes
			const fetchPromise = targetRef.limitToLast(50).once('value');
			const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('getProductsWithTimers timeout')), 5000));
			const snapshot = await Promise.race([fetchPromise, timeoutPromise]);
			const products = snapshot.val() || {};
			
			const productsWithTimers = Object.entries(products).filter(([key, product]) => {
				return product && product.timer && String(product.timer).trim() !== '';
			});
			
			logger.info(`Found ${productsWithTimers.length} products with timers in ${targetDb}`);
			return productsWithTimers;
		} catch (error) {
			logger.warn('getProductsWithTimers query timed out or failed, returning empty list', { error: error.message });
			return [];
		}
	}

	async getAllProductDeals(targetDb = 'deals') {
		try {
			const targetRef = targetDb === 'productdeals' ? this.productdealsRef : (targetDb === 'productdeals_static' ? this.staticRef : this.dealsRef);
			const snapshot = await targetRef.once('value');
			return snapshot.val() || {};
		} catch (error) {
			logger.error('getAllProductDeals error', { error: error.message });
			return {};
		}
	}

	async updateProductDeal(productCode, updates, targetDb = 'deals') {
		return this.updateIndividualProduct(productCode, updates, targetDb);
	}
}

const productDealsDB = new ProductDealsDB();
module.exports = {
	productDealsDB,
	getAllProductDeals: productDealsDB.getAllProductDeals.bind(productDealsDB),
	updateProductDeal: productDealsDB.updateProductDeal.bind(productDealsDB)
};
