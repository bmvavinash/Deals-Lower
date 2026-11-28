const xlsx = require('xlsx');
const { getModuleLogger } = require('../logger/logger');

const logger = getModuleLogger('brokerExcelParser');

/**
 * Universal Indian Broker (Zerodha, Upstox, Groww, Angel One) Excel & CSV Parser
 * Automatically identifies columns, extracts holdings, calculates valuations,
 * and formats holdings ready for portfolio import.
 */

// Known column aliases for flexible fuzzy matching
const COLUMN_ALIASES = {
  symbol: [
    'instrument', 'symbol', 'tradingsymbol', 'scrip', 'scrip name',
    'stock', 'stock name', 'ticker', 'company', 'security', 'security name'
  ],
  quantity: [
    'qty', 'qty.', 'quantity', 'available qty', 'available quantity',
    'total qty', 'net qty', 'shares', 'holding qty', 'holdings'
  ],
  buyPrice: [
    'avg. cost', 'avg cost', 'avg. price', 'avg price', 'average price',
    'buy avg', 'buy price', 'average cost', 'avg rate', 'avg. rate',
    'buy average', 'cost price', 'rate', 'price', 'purchase price'
  ],
  cmp: [
    'ltp', 'cmp', 'last price', 'last traded price', 'market price',
    'current price', 'close', 'prev. close', 'previous close'
  ],
  invested: [
    'invested', 'buy value', 'total cost', 'invested value', 'investment',
    'total investment', 'total buy value'
  ],
  currentValue: [
    'cur. val', 'cur val', 'current value', 'present value', 'market value',
    'total current value', 'current amount'
  ],
  pnl: [
    'p&l', 'unrealized p&l', 'pnl', 'net p&l', 'profit/loss', 'gain/loss',
    'total returns', 'overall p&l', 'profit / loss'
  ],
  pnlPercent: [
    'net chg.', 'net chg', 'net chg %', '% chg', 'chg %', 'p&l %',
    'unrealized p&l %', 'returns %', '% return', 'gain/loss %'
  ],
  isin: [
    'isin', 'isin code', 'security isin'
  ],
  exchange: [
    'exchange', 'exch', 'segment'
  ]
};

/**
 * Clean numeric string or cell value into a clean float
 */
function cleanNumber(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  const str = String(val).replace(/[₹$,+%\s]/g, '').trim();
  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

/**
 * Clean ticker symbol (strip -EQ, -BE, .NS, .BO, NSE:, BSE:)
 */
function cleanSymbol(val) {
  if (!val) return '';
  let str = String(val).trim().toUpperCase();
  // Strip exchange prefixes (e.g. NSE:INFY -> INFY)
  str = str.replace(/^(NSE|BSE):/i, '');
  // Strip suffixes (e.g. INFY-EQ, INFY.NS, INFY.BO, INFY-BE)
  str = str.replace(/[-.](EQ|BE|BL|SM|ST|BZ|NS|BO)$/i, '');
  // Clean special characters
  str = str.replace(/[^A-Z0-9&_]/g, '');
  return str;
}

/**
 * Check if row is a summary/metadata/total row that should be ignored
 */
function isNoiseRow(rowValues) {
  const combined = rowValues.map(v => String(v || '').toUpperCase().trim()).join(' ');
  const noiseKeywords = [
    'TOTAL', 'ACCOUNT SUMMARY', 'DISCLAIMER', 'GENERATED ON',
    'PORTFOLIO VALUE', 'PAGE ', 'SUBTOTAL', 'GRAND TOTAL'
  ];
  return noiseKeywords.some(kw => combined.includes(kw));
}

/**
 * Parse an Excel buffer, Base64 string, or file path
 * @param {Buffer|string} input - File buffer, base64 data string, or file path
 * @param {Object} options - { dematAccount: 'Zerodha', fileName: '' }
 * @returns {Object} Parsed holdings and summary
 */
function parseBrokerExcel(input, options = {}) {
  let workbook;
  try {
    if (Buffer.isBuffer(input)) {
      workbook = xlsx.read(input, { type: 'buffer' });
    } else if (typeof input === 'string') {
      if (input.startsWith('data:') && input.includes('base64,')) {
        // Strip data: URI prefix
        const base64Data = input.split('base64,')[1];
        workbook = xlsx.read(Buffer.from(base64Data, 'base64'), { type: 'buffer' });
      } else if (input.length > 500 && !input.endsWith('.xlsx') && !input.endsWith('.xls') && !input.endsWith('.csv')) {
        // Base64 string without data: header
        workbook = xlsx.read(Buffer.from(input, 'base64'), { type: 'buffer' });
      } else {
        // Assume file path
        workbook = xlsx.readFile(input);
      }
    } else {
      throw new Error('Invalid input format. Expected Buffer, Base64 string, or file path.');
    }
  } catch (err) {
    logger.error('Failed to read Excel workbook:', { error: err.message });
    throw new Error(`Unable to read spreadsheet: ${err.message}`);
  }

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('Excel workbook contains no sheets.');
  }

  // Prioritize sheets named 'Holdings', 'Portfolio', or default to first sheet
  let targetSheetName = workbook.SheetNames[0];
  const preferredSheet = workbook.SheetNames.find(s => 
    /holdings|portfolio|equity|stocks/i.test(s)
  );
  if (preferredSheet) targetSheetName = preferredSheet;

  const sheet = workbook.Sheets[targetSheetName];
  if (!sheet) {
    throw new Error(`Sheet "${targetSheetName}" could not be loaded.`);
  }

  // Convert sheet to array of rows (2D array)
  const rawRows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (!rawRows || rawRows.length === 0) {
    throw new Error('Spreadsheet appears to be empty.');
  }

  // 1. Detect Header Row
  let headerRowIndex = -1;
  let columnMap = {};
  let brokerDetected = 'Generic Broker';

  for (let r = 0; r < Math.min(15, rawRows.length); r++) {
    const row = rawRows[r];
    if (!Array.isArray(row)) continue;

    const matchedCols = {};
    row.forEach((cellVal, colIdx) => {
      const cleanHeader = String(cellVal || '').toLowerCase().trim();
      if (!cleanHeader) return;

      // Pass 1: Exact match
      for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
        if (matchedCols[field] === undefined && aliases.some(alias => cleanHeader === alias)) {
          matchedCols[field] = colIdx;
        }
      }

      // Pass 2: Substring match
      for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
        if (matchedCols[field] === undefined && aliases.some(alias => cleanHeader.includes(alias))) {
          // Guard: If header refers to unit avg/price/rate, never map to total invested
          if (field === 'invested' && (cleanHeader.includes('avg') || cleanHeader.includes('price') || cleanHeader.includes('rate') || cleanHeader.includes('cost'))) {
            continue;
          }
          matchedCols[field] = colIdx;
        }
      }
    });

    // Check if we found at least symbol and (quantity OR buyPrice)
    if (matchedCols.symbol !== undefined && (matchedCols.quantity !== undefined || matchedCols.buyPrice !== undefined)) {
      headerRowIndex = r;
      columnMap = matchedCols;
      break;
    }
  }

  if (headerRowIndex === -1) {
    // Fallback: If 1st row has text, inspect if col 0 has symbols
    const sampleVal = String(rawRows[0]?.[0] || '').trim();
    if (sampleVal) {
      columnMap = {
        symbol: 0,
        quantity: 1,
        buyPrice: 2,
        cmp: 3,
        currentValue: 4,
        pnl: 5,
        pnlPercent: 6
      };
      headerRowIndex = 0;
    } else {
      throw new Error('Could not identify holdings column headers in spreadsheet. Ensure columns for Instrument/Symbol, Quantity, and Buy Price exist.');
    }
  }

  // Detect broker flavor
  const headerStrings = (rawRows[headerRowIndex] || []).map(v => String(v).toLowerCase()).join(' ');
  if (headerStrings.includes('instrument') && headerStrings.includes('avg. cost')) {
    brokerDetected = 'Zerodha';
  } else if (headerStrings.includes('scrip name') || headerStrings.includes('buy avg. price')) {
    brokerDetected = 'Upstox';
  } else if (headerStrings.includes('stock name') && headerStrings.includes('shares')) {
    brokerDetected = 'Groww';
  } else if (headerStrings.includes('symbol name') && headerStrings.includes('ltp')) {
    brokerDetected = 'Angel One';
  }

  const defaultDemat = options.dematAccount || (brokerDetected !== 'Generic Broker' ? brokerDetected : 'Zerodha');

  // 2. Extract Data Rows
  const extractedHoldings = [];
  const seenSymbols = new Set();

  for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
    const row = rawRows[r];
    if (!Array.isArray(row) || row.length === 0) continue;
    if (isNoiseRow(row)) continue;

    const rawSymbol = row[columnMap.symbol];
    const symbol = cleanSymbol(rawSymbol);
    if (!symbol || symbol.length < 2 || symbol.length > 20) continue;

    // Skip duplicate headers if multiple sections
    if (symbol === 'INSTRUMENT' || symbol === 'SYMBOL' || symbol === 'SCRIP') continue;

    const quantity = cleanNumber(columnMap.quantity !== undefined ? row[columnMap.quantity] : 1);
    if (quantity <= 0) continue;

    const buyPrice = cleanNumber(columnMap.buyPrice !== undefined ? row[columnMap.buyPrice] : 0);
    const cmp = cleanNumber(columnMap.cmp !== undefined ? row[columnMap.cmp] : 0);
    
    // Calculated values
    const rawInvested = columnMap.invested !== undefined ? cleanNumber(row[columnMap.invested]) : 0;
    let invested = rawInvested > 0 ? rawInvested : Math.round(quantity * buyPrice * 100) / 100;
    if (invested <= 0 || (invested === buyPrice && quantity > 1)) {
      invested = Math.round(quantity * buyPrice * 100) / 100;
    }

    const rawCurVal = columnMap.currentValue !== undefined ? cleanNumber(row[columnMap.currentValue]) : 0;
    let currentValue = rawCurVal > 0 
      ? rawCurVal 
      : (cmp > 0 ? Math.round(quantity * cmp * 100) / 100 : invested);
    if (currentValue <= 0 || (currentValue === cmp && quantity > 1)) {
      currentValue = cmp > 0 ? Math.round(quantity * cmp * 100) / 100 : invested;
    }

    const rawPnl = columnMap.pnl !== undefined ? cleanNumber(row[columnMap.pnl]) : null;
    const pnl = rawPnl !== null ? rawPnl : Math.round((currentValue - invested) * 100) / 100;

    const rawPnlPct = columnMap.pnlPercent !== undefined ? cleanNumber(row[columnMap.pnlPercent]) : null;
    const pnlPercent = rawPnlPct !== null 
      ? rawPnlPct 
      : (invested > 0 ? Math.round(((currentValue - invested) / invested) * 10000) / 100 : 0);

    const isin = columnMap.isin !== undefined ? String(row[columnMap.isin] || '').trim() : '';

    extractedHoldings.push({
      symbol,
      companyName: String(rawSymbol || symbol).trim(),
      quantity,
      buyPrice,
      cmp: cmp > 0 ? cmp : buyPrice,
      invested,
      currentValue,
      pnl,
      pnlPercent,
      dematAccount: defaultDemat,
      isin,
      notes: `Imported from ${brokerDetected} Excel (${new Date().toLocaleDateString('en-IN')})`
    });

    seenSymbols.add(symbol);
  }

  if (extractedHoldings.length === 0) {
    throw new Error('No valid stock holdings could be extracted from the file. Please verify the spreadsheet contents.');
  }

  // Portfolio Totals
  const totalInvested = extractedHoldings.reduce((sum, h) => sum + h.invested, 0);
  const totalCurrentValue = extractedHoldings.reduce((sum, h) => sum + h.currentValue, 0);
  const totalPnl = totalCurrentValue - totalInvested;
  const totalPnlPercent = totalInvested > 0 ? Math.round((totalPnl / totalInvested) * 10000) / 100 : 0;

  return {
    success: true,
    brokerDetected,
    sheetName: targetSheetName,
    totalHoldings: extractedHoldings.length,
    totalInvested: Math.round(totalInvested * 100) / 100,
    totalCurrentValue: Math.round(totalCurrentValue * 100) / 100,
    totalPnl: Math.round(totalPnl * 100) / 100,
    totalPnlPercent,
    holdings: extractedHoldings
  };
}

module.exports = {
  parseBrokerExcel,
  cleanSymbol,
  cleanNumber
};
