const fs = require('fs');
const path = require('path');
const { parseStockMessage } = require('../services/stockSignalParser');
const { resolveSignalTickerAndQuote } = require('../services/marketQuoteService');
const { saveSignals, saveRawMessage, getAllSignals, memoryDB, persistLocalDB } = require('../database/stocksMultiDB');

async function reprocessArchives() {
  console.log('🔄 Starting WhatsApp Archives Reprocessing...');

  const topic6Path = 'C:/Users/anila/.gemini/antigravity/brain/f1cdb1b3-9369-4628-80c0-9f69c5c6e934/scratch/topic6_messages.json';
  const watchlistPath = 'C:/Users/anila/.gemini/antigravity/brain/f1cdb1b3-9369-4628-80c0-9f69c5c6e934/scratch/watchlist_messages.json';

  const allSignalsToSave = [];

  // 1. Process SOIC 3yr Research archives (topic 6)
  if (fs.existsSync(topic6Path)) {
    const soicMsgs = JSON.parse(fs.readFileSync(topic6Path, 'utf8'));
    console.log(`Processing ${soicMsgs.length} SOIC messages...`);

    for (const m of soicMsgs) {
      if (!m.text) continue;
      await saveRawMessage({
        source: 'WhatsApp',
        whatsappGroup: 'SOIC',
        text: m.text,
        sender: 'SOIC 3yr Research',
        timestamp: m.date ? new Date(m.date * 1000).toISOString() : new Date().toISOString()
      });

      const parsed = parseStockMessage(m.text, {
        source: 'WhatsApp',
        whatsappGroup: 'SOIC',
        sender: 'SOIC 3yr Research',
        timestamp: m.date ? new Date(m.date * 1000).toISOString() : new Date().toISOString()
      });

      console.log(`Msg ${m.messageId}: found ${parsed.signals.length} trade signals.`);
      for (const sig of parsed.signals) {
        sig.source = 'WhatsApp';
        sig.whatsappGroup = 'SOIC';
        sig.sourceGroup = 'SOIC';
        sig.sourcePriority = 1;
        sig.isSourceOfTruth = true;
        allSignalsToSave.push(sig);
      }
    }
  }

  // 2. Process Watchlist model archives
  if (fs.existsSync(watchlistPath)) {
    const wlMsgs = JSON.parse(fs.readFileSync(watchlistPath, 'utf8'));
    console.log(`Processing ${wlMsgs.length} Watchlist messages...`);

    for (const m of wlMsgs) {
      if (!m.text) continue;
      await saveRawMessage({
        source: 'WhatsApp',
        whatsappGroup: 'Watchlist',
        text: m.text,
        sender: 'Watchlist model',
        timestamp: m.date ? new Date(m.date * 1000).toISOString() : new Date().toISOString()
      });

      const parsed = parseStockMessage(m.text, {
        source: 'WhatsApp',
        whatsappGroup: 'Watchlist',
        sender: 'Watchlist model',
        timestamp: m.date ? new Date(m.date * 1000).toISOString() : new Date().toISOString()
      });

      console.log(`Watchlist Msg ${m.messageId}: found ${parsed.signals.length} trade signals.`);
      for (const sig of parsed.signals) {
        sig.source = 'WhatsApp';
        sig.whatsappGroup = 'Watchlist';
        sig.sourceGroup = 'Watchlist';
        sig.sourcePriority = 1;
        sig.isSourceOfTruth = true;
        allSignalsToSave.push(sig);
      }
    }
  }

  console.log(`\nResolving quotes & saving ${allSignalsToSave.length} total signals...`);
  const enriched = [];
  for (let i = 0; i < allSignalsToSave.length; i++) {
    const sig = allSignalsToSave[i];
    try {
      const res = await resolveSignalTickerAndQuote(sig);
      enriched.push(res || sig);
    } catch (_) {
      enriched.push(sig);
    }
    if ((i + 1) % 20 === 0 || i === allSignalsToSave.length - 1) {
      process.stdout.write(`Evaluated ${i + 1}/${allSignalsToSave.length} signals...\r`);
    }
  }
  console.log('\nSaving to Multi-DB...');
  await saveSignals(enriched);
  persistLocalDB();

  console.log('\nChecking MOTHERSON in DB...');
  const allSignals = await getAllSignals({ raw: true });
  const motherson = allSignals.find(s => s.symbol === 'MOTHERSON');
  if (motherson) {
    console.log('✅ MOTHERSON found in Multi-DB:');
    console.log(JSON.stringify(motherson, null, 2));
  } else {
    console.log('❌ MOTHERSON not found!');
  }

  console.log(`\n✅ Reprocessing finished. Total signals in DB: ${allSignals.length}`);
}

reprocessArchives().then(() => process.exit(0)).catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
