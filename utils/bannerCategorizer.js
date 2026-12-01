/**
 * Banner Categorizer
 * Automatically classifies promotional banners into canonical ecommerce categories and subcategories
 * based on platform, clickRedirectUrl, title, description, and imageUrl.
 */

const CATEGORY_TAXONOMY = {
    'fashion': {
        label: 'Fashion',
        subcategories: [
            { name: 'Shoes', patterns: [/\b(?:shoes|footwear|sneaker|sneakers|sandals|boots|slippers|mens-footwear|womens-footwear|campus|puma|adidas|reebok|nike|woodland|bata|asics|catwalk|crocs|skechers|red tape|sparx|under armour|new balance)\b/i] },
            { name: 'Accessories', patterns: [/\b(?:bag|bags|luggage|wallet|wallets|belt|belts|backpack|suitcase|safari|trolley|duffle|bags-wallets-belts|handbag|clutch)\b/i] },
            { name: 'Kurtas & Ethnic', patterns: [/\b(?:kurta|kurtas|kurti|kurtis|ethnic|saree|sarees|lehenga|anarkali|salwar|dupatta)\b/i] },
            { name: 'Dresses', patterns: [/\b(?:dress|dresses|gown|frock|jumpsuit)\b/i] },
            { name: 'T-Shirts & Tops', patterns: [/\b(?:t-shirt|t-shirts|tshirt|tshirts|tee|tees|crop top|tank top|ladies top|womens? top|polos?)\b/i] },
            { name: 'Shirts', patterns: [/\b(?:shirt|shirts|formal shirt|casual shirt)\b/i] },
            { name: 'Jeans & Denim', patterns: [/\b(?:jeans|denim|budajeansco|levis|pepe|spykar)\b/i] },
            { name: 'Pants & Trousers', patterns: [/\b(?:pants|trousers|joggers|shorts|chinos|track pants)\b/i] },
            { name: 'Innerwear', patterns: [/\b(?:innerwear|lingerie|briefs|boxers|bra|panties|vests)\b/i] },
            { name: 'Watches', patterns: [/\b(?:watch|watches|analog|chronograph|titan|fastrack|casio|fossil)\b/i] },
            { name: 'Others', patterns: [/\b(?:fashion|clothing|apparel|wear|western|ajio|trends|outfit)\b/i] }
        ]
    },
    'beauty-personal-care': {
        label: 'Beauty & Personal Care',
        subcategories: [
            { name: 'Skincare', patterns: [/\b(?:skincare|skin|face wash|serum|moisturizer|sunscreen|derma|derma co|lotion|face cream|cleanser|toner|glycolic|peeling solution|minimalist|forest essentials|cetaphil|neutrogena|biotique)\b/i] },
            { name: 'Haircare', patterns: [/\b(?:haircare|hair|shampoo|conditioner|hair oil|hair dryer|straightener|dove|loreal|tresemme|biotique|head & shoulders|clinic plus|sunsilk|pantene)\b/i] },
            { name: 'Bath & Body', patterns: [/\b(?:bath|body|bathing bar|soap|body wash|shower gel|fiama|toothbrush|toothbrushes|toothpaste|electric toothbrush|trimmer|shaver|grooming|dettol|lifebuoy|pears|nivea|vaseline)\b/i] },
            { name: 'Makeup', patterns: [/\b(?:makeup|lipstick|kajal|foundation|mascara|beauty sale|eyeliner|compact|maybelline|lakme|sugar|colorbar)\b/i] },
            { name: 'Fragrances', patterns: [/\b(?:perfume|deodorant|fragrance|cologne|body mist|fog|wild stone|axe|engage|park avenue)\b/i] },
            { name: 'Health & Nutrition', patterns: [/\b(?:complan|horlicks|bournvita|dabur|zandu|wellbeing|supplement|multivitamin|whey|protein|hpc|ayurved|chyawanprash)\b/i] },
            { name: 'Others', patterns: [/\b(?:beauty|cosmetics|beauty-and-grooming|personal care)\b/i] }
        ]
    },
    'electronics': {
        label: 'Electronics',
        subcategories: [
            { name: 'Mobiles', patterns: [/\b(?:mobile|smartphone|phone|5g|4g|iphone|vivo|oppo|xiaomi|redmi|realme|oneplus|iqoo|pixel|motorola|mivi|samsung galaxy|nothing phone|nova 2 pro|poco)\b/i] },
            { name: 'Laptops', patterns: [/\b(?:laptop|notebook|macbook|thinkpad|chromebook|gaming laptop|asus|hp|dell|lenovo|acer)\b/i] },
            { name: 'Audio', patterns: [/\b(?:audio|soundbar|soundbars|earbuds|headphone|headphones|earphone|speaker|speakers|tws|airpods|neckband|zebronics|boat|boult|noise|jbl|sony)\b/i] },
            { name: 'Wearables', patterns: [/\b(?:smartwatch|smart watch|fitness band|fitness tracker|wearable)\b/i] },
            { name: 'Televisions', patterns: [/\b(?:television|smart tv|qled|oled|android tv|google tv)\b/i, /\btv\b/i] },
            { name: 'Home Appliances', patterns: [/\b(?:refrigerator|fridge|washing machine|air conditioner|air cooler|cooler|microwave oven|chimney|dishwasher|geyser|water heater)\b/i] },
            { name: 'Cameras', patterns: [/\b(?:camera|dslr|mirrorless|gopro|action cam|dashcam|lens|tripod)\b/i] },
            { name: 'Monitors & PC', patterns: [/\b(?:pc monitor|gaming monitor|curved monitor|keyboard|mouse|router)\b/i] },
            { name: 'Others', patterns: [/\b(?:electronics|gadget|charger|power bank|cables?)\b/i] }
        ]
    },
    'home-kitchen': {
        label: 'Home & Kitchen',
        subcategories: [
            { name: 'Cookware', patterns: [/\b(?:cookware|pot|pan|cup|cups|mug|mugs|opalware|crockery|borosil|larah|dinnerware|cutlery|pressure cooker|prestige|hawkins|milton)\b/i] },
            { name: 'Furniture', patterns: [/\b(?:furniture|sofa|bed|table|chair|step-ladder|step-ladders|step ladders|ladder|storage and organization|home storage|mattress)\b/i] },
            { name: 'Kitchen Appliances', patterns: [/\b(?:mixer|grinder|blender|toaster|kettle|air fryer|cooktop|juicer)\b/i] },
            { name: 'Home Decor & Furnishing', patterns: [/\b(?:decor|curtain|curtains|cushion|clock|carpet|bedsheet|towel|home-improvement|cleaning essentials|bedding|blanket)\b/i] },
            { name: 'Others', patterns: [/\b(?:home|kitchen|appliances)\b/i] }
        ]
    },
    'sports-fitness': {
        label: 'Sports & Fitness',
        subcategories: [
            { name: 'Equipment', patterns: [/\b(?:equipment|dumbbell|treadmill|cycle|bicycle|weights|bench|yoga mat)\b/i] },
            { name: 'Clothing & Footwear', patterns: [/\b(?:sports wear|gym wear|activewear|tracksuit|running shoes|sports shoes|training shoes)\b/i] },
            { name: 'Others', patterns: [/\b(?:sports|fitness|gym)\b/i] }
        ]
    },
    'baby-kids': {
        label: 'Baby & Kids',
        subcategories: [
            { name: 'Toys', patterns: [/\b(?:toy|toys|doll|lego|action figure|board game|puzzle|remote control)\b/i] },
            { name: 'Baby Care & Clothing', patterns: [/\b(?:kids wear|baby clothing|infant wear|diaper|wipes|stroller|pram|baby care|pampers|huggies)\b/i] },
            { name: 'Others', patterns: [/\b(?:kids|baby)\b/i] }
        ]
    },
    'books-stationery': {
        label: 'Books & Stationery',
        subcategories: [
            { name: 'Books', patterns: [/\b(?:book|books|novel|fiction|non-fiction|biography|textbook)\b/i] },
            { name: 'Stationery', patterns: [/\b(?:stationery|notebook|pen|pencil|diary|art supplies)\b/i] },
            { name: 'Others', patterns: [/\b(?:reading|writing)\b/i] }
        ]
    },
    'grocery': {
        label: 'Grocery',
        subcategories: [
            { name: 'Snacks & Beverages', patterns: [/\b(?:snacks|biscuits|cookies|chips|chocolates|tea|coffee|juice|soft drinks)\b/i] },
            { name: 'Cooking Essentials', patterns: [/\b(?:cooking oil|spices|atta|rice|dal|ghee|food)\b/i] },
            { name: 'Others', patterns: [/\b(?:grocery|supermarket)\b/i] }
        ]
    },
    'garden': {
        label: 'Garden',
        subcategories: [
            { name: 'Others', patterns: [/\b(?:garden|gardening|lawn|lawn-and-gardening|plants|planters)\b/i] }
        ]
    },
    'general': {
        label: 'General & Sale',
        subcategories: [
            { name: 'Festival & Mega Sale', patterns: [/\b(?:great indian festival|big billion days|mega sale|flash sale|grand sale|clearance|festive|diwali|sale|deals)\b/i] },
            { name: 'Bank & Payment Offers', patterns: [/\b(?:bank offer|bank offers|instant discount|cashback|credit card|debit card|\bemi\b)\b/i] },
            { name: 'Promotional', patterns: [/\b(?:promotional|featured|special offers?)\b/i] }
        ]
    }
};

/**
 * Parse Ajio image filenames to extract brand and discount
 * Example: D-UHP-ST-MB-S1-P14-AASSCR-Adidas-Asics-Min45-30092026-1790681792999.jpeg
 */
function parseAjioMetadata(url) {
    if (!url || typeof url !== 'string') return null;
    try {
        const decoded = decodeURIComponent(url);
        const match = decoded.match(/([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)-(Min\d+|Under\d+|UpTo\d+|Flat\d+|Starting\d+)/i);
        if (match) {
            const rawBrands = match[1];
            const rawOffer = match[2];

            // Split brand segments and filter out internal promo codes
            const segments = rawBrands.split('-').filter(s => {
                if (/^(D|UHP|ST|MB|S\d+|P\d+|AASSCR|TOGSTERRE|AAS|MHP)$/i.test(s)) return false;
                if (/^\d+$/.test(s)) return false;
                return true;
            });

            const brands = segments.map(s => {
                return s.replace(/([a-z])([A-Z])/g, '$1 $2');
            }).join(' & ');

            let offer = rawOffer;
            const minMatch = rawOffer.match(/Min(\d+)/i);
            const underMatch = rawOffer.match(/Under(\d+)/i);
            const uptoMatch = rawOffer.match(/UpTo(\d+)/i);
            const flatMatch = rawOffer.match(/Flat(\d+)/i);

            if (minMatch) offer = `Min ${minMatch[1]}% Off`;
            else if (underMatch) offer = `Under ₹${underMatch[1]}`;
            else if (uptoMatch) offer = `Up to ${uptoMatch[1]}% Off`;
            else if (flatMatch) offer = `Flat ${flatMatch[1]}% Off`;

            if (brands) {
                return {
                    title: `${brands} - ${offer}`,
                    brandText: brands,
                    offerText: offer
                };
            }
        }
    } catch (_) {}
    return null;
}

/**
 * Extracts a human-friendly title from a landing URL if the current title is generic.
 */
function extractTitleFromUrl(url) {
    if (!url) return null;
    try {
        const decoded = decodeURIComponent(url);
        
        // Match product slug from Flipkart: /slug-here/p/
        const flipkartMatch = decoded.match(/flipkart\.com\/([^/?#]+)\/p\//);
        if (flipkartMatch && flipkartMatch[1]) {
            return flipkartMatch[1]
                .replace(/-/g, ' ')
                .replace(/\b\w/g, c => c.toUpperCase())
                .trim();
        }

        // Match collection tab from query params: collection-tab-name=...
        const colMatch = decoded.match(/collection-tab-name=([^&#]+)/);
        if (colMatch && colMatch[1]) {
            return decodeURIComponent(colMatch[1])
                .replace(/\+/g, ' ')
                .replace(/-/g, ' ')
                .replace(/\b\w/g, c => c.toUpperCase())
                .trim();
        }

        // Match category path from Flipkart: /mens-footwear/pr?
        const catPrMatch = decoded.match(/flipkart\.com\/([^/?#]+)\/pr\?/);
        if (catPrMatch && catPrMatch[1]) {
            return catPrMatch[1]
                .replace(/-/g, ' ')
                .replace(/\b\w/g, c => c.toUpperCase())
                .trim();
        }

        // Match sub-path from Flipkart: /lawn-and-gardening/pr?
        const subPrMatch = decoded.match(/\/([^/?#]+)\/pr\?/);
        if (subPrMatch && subPrMatch[1]) {
            return subPrMatch[1]
                .replace(/-/g, ' ')
                .replace(/\b\w/g, c => c.toUpperCase())
                .trim();
        }

        // Match Amazon dp slug: /Product-Title-Here/dp/
        const amzDpMatch = decoded.match(/amazon\.in\/([^/?#]+)\/dp\//);
        if (amzDpMatch && amzDpMatch[1]) {
            return amzDpMatch[1]
                .replace(/-/g, ' ')
                .replace(/\b\w/g, c => c.toUpperCase())
                .substring(0, 60)
                .trim();
        }

        // Match search keywords in Amazon / Flipkart query strings
        const searchMatch = decoded.match(/[?&](?:k|q|query)=([^&#]+)/i);
        if (searchMatch && searchMatch[1]) {
            const kw = decodeURIComponent(searchMatch[1]).replace(/[-_+]/g, ' ').trim();
            if (kw.length >= 3) {
                return kw.replace(/\b\w/g, c => c.toUpperCase()) + ' Deals';
            }
        }
    } catch (_) {}
    return null;
}

/**
 * Classifies a banner into canonical { category, subcategory, title }
 * @param {Object} banner 
 * @returns {{ category: string, subcategory: string, title: string }}
 */
function classifyBanner(banner) {
    const rawRedirect = banner.clickRedirectUrl || '';
    const imgUrl = banner.url || banner.imageUrl || '';
    const platform = (banner.platform || '').toLowerCase();
    let titleText = (banner.title || '').trim();

    // Check whether current title is generic or placeholder
    const isGenericTitle = !titleText || 
        /^banner(\s+image)?$/i.test(titleText) || 
        /^image$/i.test(titleText) || 
        /^slide$/i.test(titleText) || 
        /^untitled$/i.test(titleText) ||
        /^default$/i.test(titleText) ||
        /^offer$/i.test(titleText);

    let ajioMeta = null;
    if (platform === 'ajio' || imgUrl.includes('ajio')) {
        ajioMeta = parseAjioMetadata(imgUrl);
    }

    let urlSlug = '';
    let urlQueryParams = '';
    try {
        const parsed = new URL(decodeURIComponent(rawRedirect));
        urlSlug = parsed.pathname.replace(/[\/_-]/g, ' ');
        const colTab = parsed.searchParams.get('collection-tab-name');
        if (colTab) urlQueryParams += ' ' + colTab.replace(/[\/_-]/g, ' ');
        const searchQ = parsed.searchParams.get('k') || parsed.searchParams.get('q');
        if (searchQ) urlQueryParams += ' ' + searchQ.replace(/[\/_-]/g, ' ');
    } catch (_) {
        urlSlug = (rawRedirect || '').replace(/[\/_-]/g, ' ');
    }

    // Combine signals
    const primarySignals = [
        isGenericTitle ? '' : titleText,
        ajioMeta ? ajioMeta.title : '',
        ajioMeta ? ajioMeta.brandText : '',
        urlSlug,
        urlQueryParams
    ].join(' ').toLowerCase();

    const fullSignals = [
        primarySignals,
        banner.description || '',
        rawRedirect,
        imgUrl
    ].join(' ').toLowerCase();

    // 1. Check specific categories first
    for (const [catKey, catData] of Object.entries(CATEGORY_TAXONOMY)) {
        if (catKey === 'general') continue;
        for (const sub of catData.subcategories) {
            for (const pat of sub.patterns) {
                if (pat.test(primarySignals) || pat.test(fullSignals)) {
                    let finalTitle = titleText;
                    if (isGenericTitle) {
                        finalTitle = ajioMeta ? ajioMeta.title : (extractTitleFromUrl(rawRedirect) || `${catData.label} - ${sub.name}`);
                    }
                    return {
                        category: catKey,
                        subcategory: sub.name,
                        title: finalTitle
                    };
                }
            }
        }
    }

    // 2. Platform-specific defaults
    if (platform === 'ajio' || platform === 'myntra') {
        const platLabel = platform === 'ajio' ? 'Ajio Fashion Trends' : 'Myntra Fashion Deals';
        const finalTitle = ajioMeta ? ajioMeta.title : (isGenericTitle ? (extractTitleFromUrl(rawRedirect) || platLabel) : titleText);
        return {
            category: 'fashion',
            subcategory: 'Others',
            title: finalTitle
        };
    }

    // 3. Fallback to General & Sale
    const platName = platform ? platform.charAt(0).toUpperCase() + platform.slice(1) : 'Featured';
    let finalTitle = isGenericTitle ? (extractTitleFromUrl(rawRedirect) || `${platName} Special Deals & Offers`) : titleText;

    const generalCat = CATEGORY_TAXONOMY['general'];
    for (const sub of generalCat.subcategories) {
        for (const pat of sub.patterns) {
            if (pat.test(fullSignals)) {
                return {
                    category: 'general',
                    subcategory: sub.name,
                    title: finalTitle
                };
            }
        }
    }

    return {
        category: 'general',
        subcategory: 'Promotional',
        title: finalTitle
    };
}

module.exports = {
    CATEGORY_TAXONOMY,
    classifyBanner,
    parseAjioMetadata,
    extractTitleFromUrl
};
