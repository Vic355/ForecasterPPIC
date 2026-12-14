/* Closing / Forecast HQ readers, taken unchanged from the PR 30 site (public/index.html) so the numbers match it.
   Needs SheetJS (vendor/xlsx.full.min.js). Globals: FIELDS, detect, extract, parseForecastGrid, sheetScore, guessMonth ... */
var state = { cls: null };
/* ---------- field definitions (same as ingest_closing.py) ---------- */
var FIELDS = [
  ['nomat', 'Nomat (nomor material)', 'Kunci SKU utama', [/\bnomat\b/, /\bno\.?\s*mat\b/, /nomor\s*material/, /material\s*(no|number)/, /sap\s*(no|number|material)/]],
  ['article_code', 'Kode artikel', 'Cocokkan kelas HQ', [/article\s*code/, /kode\s*artikel/, /^article$/]],
  ['description', 'Deskripsi', 'Nama, flag edisi/promo', [/description/, /deskripsi/, /nama\s*barang/]],
  ['brand', 'Brand', 'Kelompok Brand · Kategori', [/\bbrand\b/, /\bmere?k\b/]],
  ['category', 'Kategori', 'Kelompok Brand · Kategori', [/categor/, /kategori/]],
  ['uom', 'Satuan', 'Saring baris kg', [/^uom$/, /\bunit\b/, /satuan/]],
  ['keterangan', 'Keterangan (status)', 'Fitur model v3.1 (phase-out, NPD)', [/^keterangan/]],
  ['net_weight_kg', 'Berat bersih', 'Karton → ton', [/net+\s*weight/, /berat\s*bersih/]],
  ['buffer_suggestion', 'Saran buffer saat ini', 'Buffer', [/buffer/]],
  ['opening_stock', 'Stok awal', 'Stok, cek gap', [/opening/]],
  ['free_stock', 'Stok bebas', 'Buffer, rencana produksi', [/free\s*stock/]],
  ['sc_ready_stock', 'SC ready stock', 'Stok', [/sc\s*ready/, /ready\s*stock/]],
  ['stock_on_hand', 'Stock on hand', 'Stok', [/stock\s*on\s*hand/, /\bsoh\b/]],
  ['balance_prod', 'Sisa produksi', 'Rencana vs aktual', [/balance\s*prod/]],
  ['planning_prod', 'Rencana produksi', 'Rencana vs aktual', [/planning\s*prod/, /plan(ning)?\s*produ/]],
  ['actual_tp_to_wh', 'Aktual (TP ke gudang)', 'Rencana vs aktual, cek gap', [/actual/, /tp\s*to\s*w\/?h/]],
  // not the "GAP Op.Stock+Act.Prod vs FO(ORIG)" column that comes just before SALES FORECAST (ORIG) in the closing
  ['forecast_hq_orig', 'Forecast HQ ORIG', 'Forecast HQ (apa adanya)', [/^(?!.*\bgap\b).*forecast.*orig/, /^(?!.*\bgap\b).*\(orig/]],
  ['forecast_hq_rev', 'Forecast HQ REV', 'Forecast HQ (apa adanya)', [/^(?!.*\bgap\b).*forecast.*rev/, /^(?!.*\bgap\b).*\(rev/]],
  ['inquiry_sdd', 'Inquiry (SDD)', 'Fitur ML', [/\binq/, /\bsdd\b/]],
  ['outstanding_delivery', 'Outstanding delivery', 'Pemenuhan', [/outs/]],
  ['delivery_gi', 'Delivery (GI)', 'Pemenuhan', [/\(gi\)|\bgi\b/, /deliver/]],
  ['sc_block', 'SC block', 'Fitur ML', [/sc\s*block/]],
  ['waiting_prod', 'Waiting production', 'Fitur ML', [/waiting/]],
  ['order_in', 'Order in (OI)', 'Target ML', [/order\s*in/, /^oi$|^oi\b(?!.*\bw\d)/]],
  ['gap_vs_forecast', 'Gap (stok awal + aktual − ORIG)', 'Cek kualitas', [/\bgap\b/, /less\s*\/\s*over/, /over\s*\/\s*less/]]
];
var REQUIRED = ['article_code', 'description', 'forecast_hq_orig', 'forecast_hq_rev', 'order_in'];
var TEXT_FIELDS = ['article_code', 'nomat', 'description', 'brand', 'category', 'uom', 'keterangan'];
var NUMERIC = FIELDS.map(function (f) { return f[0]; }).filter(function (f) { return TEXT_FIELDS.indexOf(f) < 0; });
var WEEK_RE = /(?:^|\s|\b)(?:w|wk|week|minggu|mg)\s*\.?\s*([1-5])\b/;
var WEEK_HEAD = /^(?:w|wk|week|minggu|mg)\s*\.?\s*([1-5])\b/;
// Weekly blocks: a W1..W5 (+Total) run under a group label such as OI, GI, OS, GAP OS vs SOH.
var WEEKLY = [[/gap/, 'gap_os_vs_soh', 'Gap OS vs SOH'], [/outs|\bos\b/, 'outstanding', 'Outstanding (OS)'], [/\(gi\)|\bgi\b|deliver/, 'delivery_gi', 'Delivery (GI)'], [/order\s*in|\boi\b/, 'order_in', 'Order in (OI)']];
// Unit comes from the sheet name: CT = carton, MT = metric ton.
function unitFromSheet(name) { var s = norm(name); if (/\bct\b|\bctn\b|carton|karton/.test(s)) return 'CT'; if (/\bmt\b|\bton\b/.test(s)) return 'MT'; return null; }
/* HQ SKU classes, built in from Stock Level Check 21 Oct 2026 (data/sku_class_hq.csv). A = Pareto (DOI target 15 days), B/C = Non Pareto (30), NPD = new product (45). */
var CLASS_BUILTIN = { asof: '2026-10-21', source: 'Stock Level Check 21 Okt 2026 (bawaan)', cols: ["article_code", "pareto_type", "hq_class", "doi_target_days", "avg_l3m_ct", "stock_target_ct", "tub_soh_ct", "tub_sisa_pp_ct", "all_soh_ct", "all_os_ct", "forecast_ct", "po_ct", "stock_status"],
  rows: [["1011001010020","Non Pareto","C",30,0,0,25,0,72,0,0,0,"Overstock"],["1011001010040","Non Pareto","C",30,0,0,11,0,54,0,0,0,"Overstock"],["1011001010050","Non Pareto","C",30,0,0,0,0,242,0,0,0,"Overstock"],["1011001010070","Non Pareto","C",30,0,0,9,0,77,0,0,0,"Overstock"],["1011001010120","Non Pareto","C",30,0,0,10,0,37,0,0,0,"Overstock"],["1011001010130","Non Pareto","C",30,0,0,15,0,81,0,0,0,"Overstock"],["1011001020220","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030010","Non Pareto","C",30,0,0,1,0,25,0,0,0,"Overstock"],["1011001030011","Pareto","A",15,42058,21029,13922,3000,22736,15354,53000,53128,"Good"],["1011001030030","Non Pareto","C",30,0,0,31,0,137,0,0,0,"Overstock"],["1011001030031","Non Pareto","C",30,0,0,14,0,20,0,0,0,"Overstock"],["1011001030040","Non Pareto","C",30,0,0,58,0,67,0,0,0,"Overstock"],["1011001030041","Non Pareto","C",30,0,0,66,0,71,0,0,0,"Overstock"],["1011001030050","Non Pareto","C",30,0,0,35,0,58,0,0,0,"Overstock"],["1011001030051","Non Pareto","C",30,0,0,6,0,54,0,0,0,"Overstock"],["1011001030061","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030069","Non Pareto","C",30,0,0,32,0,32,0,0,0,"Overstock"],["1011001030070","Non Pareto","C",30,0,0,0,0,30,0,0,0,"Overstock"],["1011001030079","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030080","Non Pareto","B",30,11422,11422,5691,0,8614,4879,14000,14272,"Good"],["1011001030089","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030090","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030099","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030100","Non Pareto","C",30,2710,2710,3027,0,4372,606,4240,2529,"Overstock"],["1011001030101","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030231","Non Pareto","C",30,862,862,3001,0,3222,354,2753,569,"Overstock"],["1011001030111","Non Pareto","C",30,2,2,150,0,352,0,0,0,"Overstock"],["1011001030120","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030121","Non Pareto","B",30,13464,13464,7548,3000,11995,2228,18000,9267,"Overstock"],["1011001030130","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030140","Non Pareto","C",30,0,0,173,0,174,1,0,1,"Overstock"],["1011001030160","Non Pareto","C",30,0,0,12,0,12,0,0,0,"Overstock"],["1011001030170","Non Pareto","C",30,0,0,20,0,236,0,0,0,"Overstock"],["1011001030180","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030190","Non Pareto","B",30,10149,10149,5479,0,9699,2113,11000,6755,"Good"],["1011001030200","Non Pareto","C",30,219,219,43,0,1378,77,237,281,"Overstock"],["1011001030210","Pareto","A",15,185273,92637,71073,57120,109070,109490,230000,230911,"Good"],["1011001030220","Non Pareto","B",30,16335,16335,16156,0,20084,3074,20000,8789,"Overstock"],["1011001040010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040020","Non Pareto","C",30,0,0,0,0,536,0,0,0,"Overstock"],["1011001040030","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040040","Non Pareto","C",30,0,0,63,0,297,0,0,0,"Overstock"],["1011001040050","Non Pareto","B",30,4058,4058,4336,0,4731,1120,4500,4317,"Good"],["1011001040060","Non Pareto","B",30,3288,3288,466,0,3421,661,4000,2203,"Good"],["1011001040100","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040110","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040120","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040130","Non Pareto","C",30,50,50,1,0,326,0,90,0,"Overstock"],["1011001040140","Non Pareto","C",30,97,97,159,0,663,179,700,488,"Overstock"],["1011001040150","Non Pareto","C",30,40,40,5,0,93,0,90,5,"Overstock"],["1011001040160","Non Pareto","B",30,15129,15129,12015,1300,14880,6361,20000,16885,"Good"],["1011001040170","Pareto","A",15,96050,48025,20900,24000,31213,35172,115000,125967,"Good"],["1011001040190","Non Pareto","C",30,278,278,0,0,28,32,900,32,"Good"],["1011001040200","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001050010","Non Pareto","C",30,26,26,188,0,303,0,0,21,"Overstock"],["1011001070020","Non Pareto","C",30,0,0,13,0,163,0,0,0,"Overstock"],["1011001070050","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001070060","Non Pareto","C",30,0,0,123,0,150,0,0,0,"Overstock"],["1011001070061","Non Pareto","B",30,8336,8336,443,2554,1530,5849,7200,10526,"Good"],["1011001070110","Non Pareto","C",30,0,0,10,0,55,0,0,0,"Overstock"],["1011001070140","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001070150","Non Pareto","C",30,0,0,0,0,10,0,0,0,"Overstock"],["1011001070160","Non Pareto","C",30,0,0,96,0,96,0,0,0,"Overstock"],["1011001070170","Non Pareto","C",30,0,0,26,0,133,0,0,0,"Overstock"],["1011001070181","Non Pareto","B",30,13040,13040,3802,1208,6754,4364,14500,12896,"Good"],["1011001070191","Non Pareto","C",30,562,562,186,0,456,13,0,166,"Good"],["1011001320011","Non Pareto","C",30,0,0,70,0,70,0,0,0,"Overstock"],["1011002090040","Non Pareto","C",30,0,0,35,0,167,0,0,0,"Overstock"],["1011002090060","Non Pareto","C",30,0,0,1,0,26,0,0,0,"Overstock"],["1011002090090","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011002090100","Non Pareto","C",30,0,0,5,0,5,0,0,0,"Overstock"],["1011002090110","Non Pareto","C",30,1804,1804,1728,712,1984,287,2400,1920,"Overstock"],["1011002090210","Non Pareto","C",30,0,0,0,0,7,0,0,0,"Overstock"],["1011002090220","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011002090230","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011002090270","Non Pareto","C",30,1189,1189,137,0,860,555,1654,1302,"Overstock"],["1011002090240","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011002090280","Non Pareto","C",30,113,113,55,0,2001,51,217,112,"Overstock"],["1011002090251","Non Pareto","B",30,5472,5472,2626,2522,2967,940,6000,4049,"Good"],["1011002090261","Non Pareto","B",30,7545,7545,1602,2726,2183,1036,8000,7511,"Good"],["1011002100021","Non Pareto","C",30,327,327,993,0,1017,104,874,231,"Overstock"],["1011003170010","Non Pareto","C",30,0,0,0,0,61,0,0,0,"Overstock"],["1011003190010","Non Pareto","C",30,6,6,4,0,55,0,0,0,"Overstock"],["1011004140040","Non Pareto","C",30,0,0,204,0,204,0,0,0,"Overstock"],["1011004140050","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011004140060","Non Pareto","C",30,0,0,1,0,1,0,0,0,"Overstock"],["1011004140070","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011004140080","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011004140120","Non Pareto","B",30,8900,8900,9380,839,10169,1774,11000,6293,"Overstock"],["1011004140130","Pareto","A",15,50511,25256,24997,2930,26415,10412,57000,57031,"Good"],["1011004140160","Non Pareto","NPD",45,1322,1983,121,0,307,385,1500,658,"Good"],["1011004140161","Non Pareto","NPD",45,817,1226,3683,0,3896,151,1000,381,"Overstock"],["1011004150020","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011005040010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011006210030","Non Pareto","B",30,8749,8749,3283,0,22973,2149,10406,8110,"Overstock"],["1011006210043","Non Pareto","C",30,0,0,7,0,7,0,0,0,"Overstock"],["1011006210063","Pareto","A",15,37259,18630,2762,0,11844,14557,47000,35690,"Good"],["1011006210070","Non Pareto","C",30,2465,2465,333,0,4377,603,2586,2506,"Overstock"],["1011006210083","Non Pareto","C",30,0,0,0,0,20,0,0,0,"Overstock"],["1011006210093","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011006210103","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011106210020","Non Pareto","NPD",45,591,886,159,0,7629,168,1000,551,"Overstock"],["1011006210113","Pareto","A",15,41007,20504,8632,0,58687,9721,56000,32797,"Overstock"],["1011006210123","Pareto","A",15,18256,9128,6915,0,32342,4876,27000,16391,"Overstock"],["1011006200041","Non Pareto","NPD",45,642,964,321,0,2599,242,2300,687,"Overstock"],["1011104340020","Non Pareto","NPD",45,732,1098,290,0,2306,106,900,309,"Overstock"],["1011101010030","Non Pareto","C",30,0,0,10,0,491,0,0,0,"Overstock"],["1011101010040","Non Pareto","C",30,0,0,20,0,348,0,0,0,"Overstock"],["1011101020010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020030","Non Pareto","C",30,0,0,31,0,31,0,0,0,"Overstock"],["1011101020040","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020060","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020080","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020090","Non Pareto","C",30,0,0,24,0,39,0,0,0,"Overstock"],["1011101020100","Pareto","A",15,32467,16234,8502,8500,18892,11129,45000,26986,"Overstock"],["1011101020110","Non Pareto","B",30,9933,9933,1099,1820,2764,1953,12000,9181,"Good"],["1011101020120","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020130","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020140","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101020150","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030010","Non Pareto","C",30,0,0,2,0,2,0,0,0,"Overstock"],["1011101030013","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030020","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030021","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030031","Non Pareto","C",30,0,0,15,0,124,0,0,0,"Overstock"],["1011101030040","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030041","Pareto","A",15,42908,21454,25185,10910,38316,13269,56000,31144,"Overstock"],["1011101030050","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030060","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030070","Non Pareto","B",30,10605,10605,19222,0,27070,6585,25000,12292,"Overstock"],["1011101030080","Non Pareto","C",30,0,0,6,0,6,0,0,0,"Overstock"],["1011101030100","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101030023","Pareto","A",15,113501,56750,6627,28500,25104,47458,87000,91474,"Good"],["1011101030110","Pareto","A",15,133487,66744,34511,7400,164081,29832,160000,98464,"Overstock"],["1011101030120","Pareto","A",15,26457,13229,12888,650,19636,7037,35000,29727,"Overstock"],["1011101040010","Non Pareto","C",30,0,0,0,0,43,0,0,0,"Overstock"],["1011101040011","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011101050010","Non Pareto","C",30,0,0,0,0,0,1,0,1,"Good"],["1011101050011","Non Pareto","C",30,0,0,1,0,5,0,0,0,"Overstock"],["1011102090010","Non Pareto","C",30,0,0,0,0,10,0,0,0,"Overstock"],["1011102090030","Non Pareto","C",30,0,0,0,0,3,0,0,0,"Overstock"],["1011102090040","Non Pareto","C",30,18,18,0,0,24,0,0,0,"Overstock"],["1011102090120","Non Pareto","C",30,508,508,441,0,773,188,1003,792,"Overstock"],["1011102090060","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011102090071","Non Pareto","C",30,0,0,13,0,13,0,0,0,"Overstock"],["1011102090080","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011102090090","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011102090110","Non Pareto","C",30,3474,3474,57,3150,423,948,4890,2659,"Good"],["1011102090130","Non Pareto","C",30,2632,2632,887,0,2223,1553,2700,3379,"Good"],["1011102090141","Non Pareto","C",30,4211,4211,3704,0,3733,2867,4795,5876,"Good"],["1011102100010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011102100020","Non Pareto","C",30,0,0,0,0,87,0,0,0,"Overstock"],["1011104150010","Non Pareto","NPD",45,2419,3629,8238,0,10105,453,2500,1770,"Overstock"],["1011104150020","Non Pareto","NPD",45,1470,2205,2893,0,3223,201,1900,2097,"Overstock"],["1011104140010","Non Pareto","C",30,0,0,0,0,6,0,0,0,"Overstock"],["1011104140031","Non Pareto","C",30,642,642,163,0,302,117,581,310,"Good"],["1011104160013","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011104160023","Non Pareto","B",30,4460,4460,2078,213,2200,1979,4998,4171,"Good"],["1011201020040","Non Pareto","C",30,0,0,20,0,20,0,0,0,"Overstock"],["1011201020070","Non Pareto","C",30,0,0,55,0,55,0,0,0,"Overstock"],["1011201020080","Non Pareto","C",30,7,7,3,0,3,0,0,0,"Good"],["1011201020090","Pareto","A",15,19438,9719,10109,0,15004,8162,25000,20464,"Overstock"],["1011201030041","Non Pareto","C",30,0,0,25,0,117,0,0,0,"Overstock"],["1011201030050","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011201030051","Non Pareto","C",30,0,0,136,0,136,0,0,0,"Overstock"],["1011203170011","Non Pareto","NPD",45,7960,11941,418,0,6189,7701,13000,13382,"Good"],["1011203370010","Non Pareto","NPD",45,2096,3145,530,0,2810,391,1600,646,"Good"],["1011201030190","Pareto","A",15,17653,8827,6142,0,20627,3829,22000,16933,"Overstock"],["1011201030070","Non Pareto","C",30,0,0,70,0,147,0,0,0,"Overstock"],["1011201030080","Non Pareto","C",30,0,0,0,0,219,0,0,0,"Overstock"],["1011201030121","Non Pareto","C",30,0,0,0,0,119,0,0,0,"Overstock"],["1011201030211","Pareto","A",15,44329,22165,10079,4000,31049,14743,60000,42514,"Overstock"],["1011201030140","Pareto","A",15,329625,164812,609,0,131114,13468,383000,66042,"Good"],["1011201030150","Pareto","A",15,65391,32695,371,0,7554,2901,22000,8900,"Good"],["1011201030160","Pareto","A",15,7989,3995,141,0,544,402,0,402,"Good"],["1011201050010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011201050023","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011201050031","Non Pareto","C",30,0,0,12,0,12,0,0,0,"Overstock"],["1011201050011","Pareto","A",15,112057,56028,32849,23761,48463,24242,115000,80682,"Overstock"],["1011201050040","Non Pareto","C",30,0,0,296,0,350,0,0,0,"Overstock"],["1011201290010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011202090020","Non Pareto","C",30,0,0,214,0,232,0,0,0,"Overstock"],["1011202090040","Non Pareto","C",30,0,0,78,0,78,0,0,0,"Overstock"],["1011202090050","Non Pareto","B",30,22838,22838,7970,0,9895,7199,23000,17098,"Good"],["1011202100030","Non Pareto","C",30,0,0,12,0,12,0,0,0,"Overstock"],["1011202100070","Non Pareto","C",30,0,0,150,0,150,0,0,0,"Overstock"],["1011202100080","Pareto","A",15,62196,31098,5497,11528,27395,18381,65000,47046,"Overstock"],["1011203190010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011203190030","Non Pareto","B",30,5703,5703,2103,0,3121,1649,6200,7053,"Good"],["1011303190060","Non Pareto","C",30,1481,1481,616,793,785,477,1500,1248,"Good"],["1011303190090","Non Pareto","B",30,5094,5094,1442,0,2714,2182,5211,6015,"Good"],["1011303190091","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011401010030","Non Pareto","C",30,1375,1375,46,550,87,632,1479,1388,"Good"],["1011401010040","Non Pareto","C",30,655,655,1237,0,1278,56,1054,614,"Overstock"],["1011401020010","Non Pareto","C",30,1722,1722,57,0,801,128,1934,1666,"Good"],["1011401020030","Non Pareto","C",30,3133,3133,828,130,1295,217,3732,2622,"Good"],["1011401020040","Non Pareto","B",30,14051,14051,1328,1830,2697,2793,16129,12916,"Good"],["1011402090020","Non Pareto","C",30,3582,3582,2017,0,2267,306,4599,4341,"Good"],["1011402090030","Non Pareto","C",30,672,672,26,0,785,70,1007,499,"Overstock"],["1011402090070","Pareto","A",15,46253,23127,8661,22322,8803,7523,48000,46738,"Overstock"],["1011402090130","Non Pareto","C",30,4857,4857,162,0,2618,765,4042,5187,"Good"],["1011402090160","Non Pareto","C",30,3717,3717,2715,0,2776,334,4161,3085,"Good"],["1011402100020","Non Pareto","C",30,1577,1577,168,470,205,235,2158,2620,"Good"],["1011402100030","Pareto","A",15,50635,25318,13183,13500,15382,4838,57000,45819,"Good"],["1011402110020","Non Pareto","C",30,0,0,0,0,0,10,0,10,"Good"],["1011402110030","Non Pareto","B",30,3278,3278,449,3108,542,243,4000,1720,"Overstock"],["1011402110040","Pareto","A",15,49931,24966,7576,12955,9204,5903,50000,42919,"Good"],["1011402110060","Non Pareto","NPD",45,2766,4150,2876,0,3568,570,2500,918,"Good"],["1011403170010","Non Pareto","B",30,3746,3746,1914,460,2231,942,4000,4212,"Good"],["1011403170020","Non Pareto","B",30,6703,6703,618,3900,678,2247,7500,6969,"Good"],["1011403170030","Non Pareto","C",30,297,297,90,0,434,0,343,178,"Overstock"],["1011403170040","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011403170050","Non Pareto","C",30,755,755,23,0,982,159,1166,595,"Overstock"],["1011403170060","Non Pareto","C",30,0,0,20,0,20,0,0,0,"Overstock"],["1011403170070","Non Pareto","C",30,0,0,2772,4000,2772,0,0,0,"Overstock"],["1011403170080","Non Pareto","C",30,13,13,65,0,65,0,53,50,"Overstock"],["1011403180010","Non Pareto","C",30,400,400,32,0,242,8,368,329,"Good"],["1011403180020","Non Pareto","C",30,3214,3214,1040,1440,1290,843,3800,3536,"Good"],["1011403190010","Non Pareto","C",30,457,457,677,0,702,35,599,639,"Overstock"],["1011403190030","Non Pareto","C",30,3610,3610,598,2312,782,919,4500,3474,"Good"],["1011403190040","Non Pareto","C",30,1299,1299,756,0,802,46,1600,1262,"Good"],["1011404120010","Non Pareto","C",30,1308,1308,409,0,1296,135,1800,1528,"Good"],["1011404130020","Non Pareto","B",30,7269,7269,445,0,3108,635,7200,7992,"Good"],["1011404140010","Non Pareto","C",30,332,332,154,0,159,7,425,196,"Good"],["1011404140030","Non Pareto","C",30,138,138,11,0,11,125,100,140,"Good"],["1011404150010","Non Pareto","C",30,161,161,285,0,291,0,217,120,"Overstock"],["1011404160010","Non Pareto","C",30,0,0,19,0,19,0,0,0,"Overstock"],["1011404160050","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011404160060","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011404160070","Non Pareto","C",30,213,213,0,0,48,521,450,695,"Good"],["1011404160080","Pareto","A",15,137317,68659,3736,25830,17962,45595,140000,139056,"Good"],["1011404160110","Non Pareto","NPD",45,5986,8979,1206,0,1890,1580,5500,2398,"Good"],["1011404160090","Pareto","A",15,28889,14445,5242,0,14695,4513,37000,24505,"Overstock"],["1011601020080","Non Pareto","C",30,502,502,847,0,847,228,873,532,"Overstock"],["1011601020120","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601020140","Non Pareto","C",30,661,661,0,0,307,186,332,1014,"Good"],["1011601020310","Non Pareto","B",30,7266,7266,183,3200,251,2281,5000,5817,"Good"],["1011601020200","Non Pareto","C",30,0,0,0,0,45,0,0,0,"Overstock"],["1011601020280","Non Pareto","C",30,38,38,120,0,120,0,60,0,"Overstock"],["1011601020290","Non Pareto","C",30,16,16,342,0,342,0,30,0,"Overstock"],["1011601020300","Non Pareto","C",30,0,0,0,0,41,0,0,0,"Overstock"],["1011601020320","Non Pareto","C",30,270,270,330,0,544,27,0,57,"Overstock"],["1011601030090","Non Pareto","C",30,615,615,3076,0,3076,320,1001,968,"Overstock"],["1011601030100","Non Pareto","C",30,10,10,0,0,0,0,0,0,"Good"],["1011601030120","Non Pareto","C",30,354,354,707,0,722,0,250,0,"Overstock"],["1011601030130","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601030160","Non Pareto","C",30,694,694,394,0,415,97,834,1058,"Good"],["1011601030190","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601030210","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601030261","Non Pareto","C",30,309,309,94,0,94,0,350,0,"Good"],["1011601030270","Non Pareto","C",30,66,66,143,0,143,0,85,0,"Overstock"],["1011601030280","Non Pareto","C",30,0,0,4,0,189,0,0,0,"Overstock"],["1011601030290","Non Pareto","C",30,0,0,36,0,36,0,0,0,"Overstock"],["1011601030310","Non Pareto","C",30,149,149,78,0,78,73,0,167,"Good"],["1011601030320","Non Pareto","B",30,1559,1559,0,0,43,0,0,0,"Good"],["1011601030370","Non Pareto","B",30,7449,7449,5,8500,606,10314,9000,16640,"Good"],["1011601040161","Non Pareto","NPD",45,2083,3124,1105,0,1256,1491,1000,2317,"Good"],["1011601040040","Non Pareto","B",30,279,279,0,0,13,0,0,0,"Good"],["1011601040160","Non Pareto","B",30,3974,3974,731,2800,1113,1479,4000,4577,"Good"],["1011601040050","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601040150","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601050060","Non Pareto","C",30,0,0,45,0,45,0,0,0,"Overstock"],["1011601050110","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011601070030","Non Pareto","C",30,0,0,7,0,13,0,0,0,"Overstock"],["1011601070060","Non Pareto","C",30,151,151,688,450,793,3,600,77,"Overstock"],["1011602090170","Non Pareto","C",30,0,0,2812,0,2896,0,0,0,"Overstock"],["1011602090260","Non Pareto","C",30,952,952,720,0,720,500,2000,2635,"Good"],["1011602090410","Non Pareto","B",30,0,0,1,0,2,97,0,97,"Good"],["1011602090690","Non Pareto","C",30,89,89,394,0,394,0,71,0,"Overstock"],["1011602090700","Non Pareto","C",30,201,201,123,0,123,0,221,0,"Good"],["1011602090710","Non Pareto","C",30,219,219,1210,0,1210,0,206,0,"Overstock"],["1011602090750","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011602090760","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011602090011","Non Pareto","C",30,321,321,1476,0,1553,161,330,272,"Overstock"],["1011602090830","Non Pareto","C",30,11,11,193,0,193,0,0,6,"Overstock"],["1011602100060","Non Pareto","C",30,0,0,59,0,59,0,0,0,"Overstock"],["1011603170040","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011603170050","Non Pareto","C",30,334,334,153,0,153,0,400,150,"Good"],["1011603170060","Non Pareto","C",30,172,172,1,0,1,277,399,300,"Good"],["1011603190111","Non Pareto","C",30,0,0,1,0,1,0,0,0,"Overstock"],["1011603190151","Non Pareto","C",30,111,111,192,0,211,0,23,5,"Overstock"],["1011603190140","Non Pareto","C",30,257,257,603,0,603,0,350,0,"Overstock"],["1011603190160","Non Pareto","C",30,383,383,1607,0,1781,0,1000,100,"Overstock"],["1011604130050","Non Pareto","C",30,0,0,1,0,4,0,0,0,"Overstock"],["1011604130060","Non Pareto","C",30,0,0,0,0,32,0,0,0,"Overstock"],["1011604130070","Non Pareto","C",30,75,75,738,0,740,69,256,139,"Overstock"],["1011604140060","Non Pareto","C",30,3972,3972,100,0,2208,3759,5000,6470,"Good"],["1011604160010","Non Pareto","C",30,1011,1011,1265,0,1373,618,1658,1725,"Good"],["1011606210013","Non Pareto","B",30,15758,15758,197,0,10610,5566,13000,20912,"Good"],["1011606210023","Non Pareto","B",30,14624,14624,4480,0,15931,3456,12000,18964,"Good"],["1011701020030","Non Pareto","C",30,0,0,58,0,58,0,0,0,"Overstock"],["1011701040020","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011702110010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011702110020","Non Pareto","C",30,163,163,218,0,268,121,500,261,"Good"],["1011703190010","Non Pareto","C",30,601,601,693,0,730,354,909,913,"Good"],["1011703190030","Non Pareto","C",30,0,0,142,0,142,0,0,0,"Overstock"],["1011703190050","Non Pareto","C",30,543,543,777,0,809,0,925,670,"Overstock"],["1011703190070","Non Pareto","C",30,1799,1799,752,603,752,1000,2100,2000,"Good"],["1011704160031","Non Pareto","C",30,2267,2267,3002,0,3212,814,2994,1934,"Overstock"],["1012106210020","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1012106210030","Non Pareto","C",30,0,0,0,0,1,0,0,0,"Overstock"],["1012110300020","Non Pareto","C",30,18,18,87,0,474,6,0,12,"Overstock"],["1012110310010","Non Pareto","C",30,0,0,20,0,2858,0,0,0,"Overstock"],["1012110310030","Non Pareto","C",30,0,0,31,0,996,0,0,0,"Overstock"],["1012110310040","Non Pareto","C",30,0,0,68,0,1585,0,0,0,"Overstock"],["1012504130011","Non Pareto","C",30,325,325,717,0,717,2,250,22,"Overstock"],["1011602090660","Non Pareto","C",30,0,0,0,0,32,0,0,0,"Overstock"],["1011002100011","Non Pareto","C",30,88,88,227,0,453,0,497,11,"Overstock"],["1011006210051","Non Pareto","C",30,2301,2301,944,0,2462,1223,2031,3712,"Good"],["1011006210061","Non Pareto","C",30,8,8,497,0,1056,0,0,0,"Overstock"],["1011606210041","Non Pareto","C",30,127,127,23,0,323,86,102,140,"Overstock"],["1011606210031","Non Pareto","C",30,110,110,35,0,245,89,118,128,"Overstock"],["1011601030350","Non Pareto","C",30,97,97,292,0,339,3,81,24,"Overstock"],["1011601020330","Non Pareto","C",30,2320,2320,542,0,542,502,1200,1299,"Good"],["1012502090011","Non Pareto","C",30,706,706,226,0,226,174,562,302,"Good"],["1011602090590","Non Pareto","C",30,0,0,856,0,856,0,0,0,"Overstock"],["1011601050100","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011104340010","Non Pareto","C",30,0,0,22,0,22,0,0,0,"Overstock"],["1012504350010","Non Pareto","C",30,468,468,84,0,1234,44,248,162,"Overstock"],["1012504350020","Non Pareto","C",30,203,203,116,0,209,90,219,196,"Good"],["1012503370010","Non Pareto","C",30,318,318,206,0,770,101,427,133,"Overstock"],["1011403180040","Non Pareto","C",30,7,7,801,0,844,0,5,0,"Overstock"],["1011403190060","Non Pareto","C",30,0,0,233,0,238,0,0,0,"Overstock"],["1011403170090","Non Pareto","C",30,41,41,80,0,90,30,0,630,"Overstock"],["1011404160100","Non Pareto","C",30,9,9,3,0,13,0,0,0,"Overstock"],["1011001030131","Pareto","A",15,70729,35365,50632,64000,50632,8650,80000,49230,"Overstock"],["1011001040011","Non Pareto","NPD",45,3616,5424,4897,6700,4897,242,2000,2113,"Overstock"],["1011001030353","Non Pareto","B",30,24283,24283,21571,26297,21571,1283,28000,9415,"Overstock"],["1011101030140","Non Pareto","NPD",45,9170,13755,4590,397,4590,7081,5500,9754,"Good"],["1011104160033","Non Pareto","C",30,0,0,47,0,56,0,0,0,"Overstock"],["1011001380020","Non Pareto","NPD",45,0,0,0,0,0,0,0,0,"Good"],["1012501380011","Non Pareto","B",30,7991,7991,5280,0,5280,1375,6000,5286,"Good"],["1012501380010","Non Pareto","C",30,52,52,961,0,961,0,399,150,"Overstock"],["1012501380021","Non Pareto","C",30,3574,3574,5606,300,5606,381,3000,2476,"Overstock"],["1012501380020","Non Pareto","C",30,232,232,104,0,112,52,134,206,"Good"],["1011101020160","Non Pareto","C",30,0,0,14,0,14,0,0,0,"Overstock"],["1011201030230","Pareto","A",15,5856,2928,6879,0,15634,600,12000,1939,"Overstock"],["1011201030221","Pareto","A",15,80396,40198,124188,27200,156232,88864,0,243334,"Overstock"],["1011603170110","Non Pareto","C",30,0,0,10,0,10,12,0,12,"Good"],["1011005250032","Non Pareto","C",30,0,0,1745,0,2208,38,0,4775,"Overstock"],["1012501380031","Non Pareto","NPD",45,333,500,4251,0,4251,0,6000,500,"Overstock"],["1012501380041","Non Pareto","NPD",45,1433,2150,4424,8500,4424,886,9000,1600,"Overstock"],["1011404140040","Non Pareto","NPD",45,0,0,4320,3600,4420,6177,0,11722,"Overstock"],["1011101380010","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030360","Non Pareto","C",30,0,0,5438,14400,5438,4333,0,6500,"Overstock"],["1011101380020","Non Pareto","C",30,0,0,0,2800,0,552,0,552,"Overstock"],["1011001380040","Non Pareto","C",30,0,0,0,4000,0,350,0,350,"Overstock"],["1011601040101","Non Pareto","NPD",45,192,288,57,700,57,1,1000,1,"Overstock"],["1011001030380","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040210","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001030370","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011001040220","Non Pareto","C",30,0,0,0,0,0,0,0,0,"Good"],["1011404160130","Non Pareto","NPD",45,153,229,55,0,432,10,1922,169,"Overstock"],["1011404160120","Non Pareto","NPD",45,427,641,100,0,2357,56,2987,324,"Overstock"],["1011404160140","Non Pareto","NPD",45,4875,7313,1055,0,8784,3481,40641,12920,"Overstock"],["1011404160150","Non Pareto","NPD",45,494,741,311,0,4813,413,5223,1027,"Overstock"]] };
var fmt = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });
function n(v) { return v === null || v === undefined ? '–' : fmt.format(v); }
function norm(t) { return String(t === null || t === undefined ? '' : t).replace(/\s+/g, ' ').trim().toLowerCase(); }
function colName(c) { var s = ''; c += 1; while (c > 0) { var m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; }
function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]; }); }

function parseNumber(v) {
  if (v === null || v === undefined) return [null, null];
  if (typeof v === 'number') return [v, null];
  if (typeof v === 'boolean') return [null, 'boolean'];
  var s = String(v).trim();
  if (s === '') return [null, null];
  if (s.charAt(0) === '#') return [null, s];
  if (s === '-' || s === '–' || s === '—') return [0, null];
  var neg = s.charAt(0) === '(' && s.charAt(s.length - 1) === ')';
  s = s.replace(/[()\s ]/g, '');
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^-?\d+,\d+$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  var x = Number(s);
  if (!isFinite(x) || s === '') return [null, 'bukan angka: ' + v];
  return [neg ? -x : x, null];
}
function looksLikeCode(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'number') v = Math.round(v);
  return /^[0-9A-Z][0-9A-Z\-]{5,}$/.test(String(v).trim().toUpperCase());
}
function cleanCode(v) { if (typeof v === 'number') v = Math.round(v); return String(v).trim().toUpperCase(); }

/* ---------- a sheet as a simple grid: {rows, cols, get(r,c), merges} (0-based) ---------- */
function gridFromSheet(ws) {
  var ref = ws['!ref'];
  if (!ref) return { rows: 0, cols: 0, get: function () { return null; }, merges: [] };
  var rg = XLSX.utils.decode_range(ref);
  return {
    rows: rg.e.r + 1, cols: rg.e.c + 1, merges: ws['!merges'] || [],
    get: function (r, c) {
      var cell = ws[XLSX.utils.encode_cell({ r: r, c: c })];
      if (!cell) return null;
      if (cell.t === 'e') return cell.w || '#ERR';
      return cell.v;
    }
  };
}
/* ---------- cell colours from the .xlsx itself (red / strikethrough rows) ---------- */
// SheetJS community does not expose font colours, so read styles.xml, sharedStrings.xml and the sheet XML from the zip.
// Returns { 'r,c': 'merah' | 'coret' } for cells whose font or fill is red, or whose font is struck through.

function sheetScore(name, g, plant) {
  var score = 0, nm = norm(name);
  if (plant && nm.indexOf(plant) >= 0) score += 3;
  if (nm.indexOf('stock') >= 0 && (nm.indexOf('prod') >= 0 || nm.indexOf('control') >= 0)) score += 1;
  var u = unitFromSheet(name);
  if (u === 'CT') score += 2;
  // closings from 2026 also carry an "Ecomm (CT)" sheet (and NAT / Direct roll-ups) with the same PLAN code: prefer the
  // mill's own sheet, e.g. "SRG (CT)" for plant 7079
  var mill = { '7079': 'srg' }[String(plant || '').trim()];
  if (mill && new RegExp('(^|[^a-z])' + mill + '([^a-z]|$)').test(nm)) score += 3;
  if (/ecom|\bnat\b|direct|^sum\b/.test(nm)) score -= 3;
  if (u === 'MT') score -= 4;
  for (var r = 0; r < Math.min(12, g.rows); r++) {
    var t = '';
    for (var c = 0; c < Math.min(15, g.cols); c++) { var v = g.get(r, c); if (v !== null) t += ' ' + v; }
    t = norm(t);
    if (plant && t.indexOf(plant) >= 0) score += 2;
    if (t.indexOf('stock & production control') >= 0 || t.indexOf('stock and production control') >= 0) score += 2;
  }
  return score;
}

/* ---------- layout detection ---------- */
function detect(g) {
  var anchor = -1, codeCol = -1;
  for (var r = 0; r < Math.min(60, g.rows) && anchor < 0; r++) {
    for (var c = 0; c < Math.min(40, g.cols); c++) {
      if (/article|kode\s*artikel/.test(norm(g.get(r, c)))) { anchor = r; codeCol = c; break; }
    }
  }
  if (anchor < 0) return { error: 'Baris judul tidak ditemukan: tidak ada "Article Code" di 60 baris pertama.' };
  var firstData = anchor + 1;
  for (var r2 = anchor + 1; r2 < Math.min(anchor + 8, g.rows); r2++) { if (looksLikeCode(g.get(r2, codeCol))) { firstData = r2; break; } }
  var last = anchor;
  for (var r3 = anchor + 1; r3 < firstData; r3++) {
    var filled = 0;
    for (var c3 = 0; c3 < g.cols; c3++) { var v3 = g.get(r3, c3); if (v3 !== null && v3 !== '') filled++; }
    if (filled < 2) break;
    last = r3;
  }
  // header text per column, merged cells filled across their span
  var band = {};
  for (var rb = anchor; rb <= last; rb++) { band[rb] = []; for (var cb = 0; cb < g.cols; cb++) band[rb][cb] = g.get(rb, cb); }
  g.merges.forEach(function (m) {
    var v = g.get(m.s.r, m.s.c);
    for (var rr = m.s.r; rr <= m.e.r; rr++) if (band[rr]) for (var cc = m.s.c; cc <= Math.min(m.e.c, g.cols - 1); cc++) band[rr][cc] = v;
  });
  // weekly blocks: find each W1 cell in the rows around the header, read its group label above it
  var mergeAt = {};
  g.merges.forEach(function (m) { for (var rr = m.s.r; rr <= m.e.r; rr++) for (var cc = m.s.c; cc <= m.e.c; cc++) mergeAt[rr + ',' + cc] = g.get(m.s.r, m.s.c); });
  var txt = function (r, c) { var v = g.get(r, c); if ((v === null || v === '') && ((r + ',' + c) in mergeAt)) v = mergeAt[r + ',' + c]; return norm(v); };
  var weekly = {}, weeklyCols = {}, weeklyGroups = [];
  for (var rw = Math.max(0, anchor - 3); rw <= last; rw++) {
    for (var cw = 0; cw < g.cols; cw++) {
      var m1 = WEEK_HEAD.exec(txt(rw, cw));
      if (!m1 || m1[1] !== '1') continue;
      var parent = '';
      for (var rp = rw - 1; rp >= Math.max(0, rw - 3) && !parent; rp--) {
        for (var cp = cw; cp <= Math.min(cw + 5, g.cols - 1) && !parent; cp++) parent = txt(rp, cp);
      }
      // Label placed one or two columns left of W1 (e.g. over a key column), only if that column is not part of another week block.
      for (var rp2 = rw - 1; rp2 >= Math.max(0, rw - 3) && !parent; rp2--)
        for (var cp2 = cw - 1; cp2 >= Math.max(0, cw - 2) && !parent; cp2--) { var hx = txt(rw, cp2); if (!WEEK_HEAD.test(hx) && !/^total/.test(hx) && !mergeAt[rp2 + ',' + cp2]) parent = txt(rp2, cp2); }
      var meas = null;
      for (var i = 0; i < WEEKLY.length; i++) if (WEEKLY[i][0].test(parent)) { meas = WEEKLY[i]; break; }
      var group = { label: parent || '(tanpa judul)', measure: meas ? meas[1] : null, cols: [], total: null };
      for (var cc2 = cw; cc2 <= Math.min(cw + 6, g.cols - 1); cc2++) {
        var h2 = txt(rw, cc2), mw = WEEK_HEAD.exec(h2);
        if (mw && (cc2 === cw || mw[1] !== '1')) { group.cols.push(cc2); weeklyCols[cc2] = rw; if (meas && !((meas[1] + '_' + mw[1]) in weekly)) weekly[meas[1] + '_' + mw[1]] = cc2; }
        else if (/^total/.test(h2)) { group.total = cc2; weeklyCols[cc2] = rw; break; }
        else if (cc2 > cw) break;
      }
      group.row = rw; group.start = cw;
      weeklyGroups.push(group);
      cw = group.total !== null ? group.total : group.cols[group.cols.length - 1];
    }
  }
  // Fallback when a group has no label straight above it: take the labels in that row in order.
  if (weeklyGroups.some(function (gr) { return !gr.measure; }) && weeklyGroups.length) {
    var lr = weeklyGroups[0].row - 1, labels = [];
    for (var cl = weeklyGroups[0].start; lr >= 0 && cl < g.cols; cl++) { var lt = txt(lr, cl); if (lt && labels.indexOf(lt) < 0) labels.push(lt); }
    weeklyGroups.forEach(function (gr, k) {
      if (gr.measure || !labels[k]) return;
      for (var i = 0; i < WEEKLY.length; i++) if (WEEKLY[i][0].test(labels[k])) { gr.measure = WEEKLY[i][1]; gr.label = labels[k]; break; }
      if (!gr.measure) return;
      gr.cols.forEach(function (c) { var mw = WEEK_HEAD.exec(txt(gr.row, c)); var key = gr.measure + '_' + mw[1]; if (!(key in weekly)) weekly[key] = c; });
    });
  }
  var headers = {};
  for (var ch = 0; ch < g.cols; ch++) {
    var parts = [];
    for (var rh = anchor; rh <= last; rh++) { var t = norm(band[rh][ch]); if (t && parts.indexOf(t) < 0) parts.push(t); }
    if (parts.length) headers[ch] = parts;
  }
  var columns = {}, unmapped = {};
  Object.keys(headers).forEach(function (k) {
    var c = +k, parts = headers[c], full = parts.join(' | ');
    if (c in weeklyCols) return;
    for (var j = 0; j < FIELDS.length; j++) {
      var f = FIELDS[j];
      if (f[0] in columns) continue;
      if (f[3].some(function (p) { return p.test(full); })) { columns[f[0]] = c; return; }
    }
    unmapped[c] = full;
  });
  if (!('article_code' in columns)) columns.article_code = codeCol;
  weeklyGroups.forEach(function (gr) { if (!gr.measure) gr.cols.forEach(function (c) { unmapped[c] = gr.label + ' | ' + txt(weeklyCols[c], c); }); });
  // The weekly table may carry its own Nomat / Article Code column (then rows are joined by that key, not by row).
  var weeklyKeyCol = null, weeklyKeyKind = null;
  if (weeklyGroups.length) {
    var w0 = Math.min.apply(null, weeklyGroups.map(function (gr) { return gr.start; }));
    var mainCols = Object.keys(columns).map(function (k) { return columns[k]; });
    for (var kc = w0 - 1; kc >= Math.max(0, w0 - 6) && weeklyKeyCol === null; kc--) {
      if (mainCols.indexOf(kc) >= 0) break;
      var ht = (headers[kc] || []).join(' ');
      if (/nomat|no\.?\s*mat|material|article|kode/.test(ht)) { weeklyKeyCol = kc; weeklyKeyKind = /article|kode\s*art/.test(ht) ? 'article_code' : 'nomat'; }
    }
    if (weeklyKeyCol !== null) delete unmapped[weeklyKeyCol];
  }
  return { anchor: anchor, firstData: last + 1, headers: headers, columns: columns, weekly: weekly, weeklyGroups: weeklyGroups, weeklyText: txt, unmapped: unmapped, weeklyKeyCol: weeklyKeyCol, weeklyKeyKind: weeklyKeyKind };
}

/* ---------- row extraction + checks ---------- */
var TOTAL_RE = /\b(total|sub\s*total|grand)\b/;
function extract(g, lay) {
  // Primary key = Nomat (nomor material); Article Code is kept alongside and used for the HQ class list.
  var cols = lay.columns, codeC = cols.article_code, nomatC = cols.nomat, descC = cols.description, uomC = cols.uom;
  var rows = [], weekly = [], issues = [], seen = {}, family = null, byKey = {}, byArticle = {};
  var weekKeys = Object.keys(lay.weekly).sort();
  var oiGroup = (lay.weeklyGroups || []).filter(function (gr) { return gr.measure === 'order_in'; })[0];
  var isSku = function (r) { return looksLikeCode(g.get(r, codeC)) || (nomatC !== undefined && looksLikeCode(g.get(r, nomatC))); };
  for (var r = lay.firstData; r < g.rows; r++) {
    var codeV = g.get(r, codeC), desc = descC !== undefined ? g.get(r, descC) : null;
    if (!isSku(r)) {
      var txt = '';
      for (var c = 0; c <= Math.min(codeC + 3, g.cols - 1); c++) { var v = g.get(r, c); if (v !== null) txt += ' ' + v; }
      if (descC !== undefined && desc !== null) txt += ' ' + desc;
      txt = norm(txt);
      if (txt && !TOTAL_RE.test(txt)) {
        var hasNum = Object.keys(cols).some(function (f) { var cc = cols[f]; if (cc === codeC || cc === descC) return false; var x = g.get(r, cc); return typeof x === 'number' && x !== 0; });
        if (!hasNum) family = (desc !== null ? String(desc) : txt).trim();
      }
      continue;
    }
    var art = looksLikeCode(codeV) ? cleanCode(codeV) : null;
    var nomat = nomatC !== undefined && looksLikeCode(g.get(r, nomatC)) ? cleanCode(g.get(r, nomatC)) : null;
    var key = nomat || art;
    if (uomC !== undefined && ['kg', 'kgs', 'kilogram'].indexOf(norm(g.get(r, uomC))) >= 0) { issues.push([key, r, 'kg_row', 'baris ' + (r + 1)]); continue; }
    if (seen[key] !== undefined) { issues.push([key, r, 'duplicate_code', 'juga di baris ' + (seen[key] + 1)]); continue; }
    seen[key] = r;
    var rec = { sku_id: key, nomat: nomat, article_code: art, family: family, source_row: r + 1, description: desc !== null ? String(desc).trim() : null, issues: [] };
    if (g.marks) { var ff = [codeC, nomatC, descC].map(function (cc) { return cc === undefined ? null : g.marks[r + ',' + cc]; }).filter(Boolean); rec.font_flag = ff.indexOf('coret') >= 0 ? 'coret' : ff.length ? 'merah' : null; }
    if (!nomat) { issues.push([key, r, 'no_nomat', 'memakai Article Code sebagai kunci']); rec.issues.push('no_nomat'); }
    ['brand', 'category', 'keterangan'].forEach(function (f) { var x = cols[f] !== undefined ? g.get(r, cols[f]) : null; rec[f] = x === null || String(x).trim() === '' ? null : String(x).trim(); }); // closing sheets with Brand / Category columns
    rec.uom = uomC !== undefined && g.get(r, uomC) !== null ? String(g.get(r, uomC)).trim().toUpperCase() : (lay.unit || null);
    NUMERIC.forEach(function (f) {
      if (cols[f] === undefined) return;
      var p = parseNumber(g.get(r, cols[f]));
      rec[f] = p[0];
      if (p[1]) { issues.push([key, r, 'bad_value', f + ': ' + p[1]]); rec.issues.push('bad_value'); }
    });
    rows.push(rec); byKey[key] = rec; if (art) byArticle[art] = rec;
    if (lay.weeklyKeyCol === null || lay.weeklyKeyCol === undefined) readWeeks(r, rec);
  }
  // Weekly table with its own key column: join by Nomat / Article Code instead of by row.
  if (lay.weeklyKeyCol !== null && lay.weeklyKeyCol !== undefined) {
    for (var rw = lay.firstData; rw < g.rows; rw++) {
      var kv = g.get(rw, lay.weeklyKeyCol);
      if (!looksLikeCode(kv)) continue;
      var target = lay.weeklyKeyKind === 'article_code' ? byArticle[cleanCode(kv)] : byKey[cleanCode(kv)];
      if (target) readWeeks(rw, target);
    }
  }
  function readWeeks(r, rec) {
    weekKeys.forEach(function (k) {
      var p = parseNumber(g.get(r, lay.weekly[k])), m = k.slice(0, k.lastIndexOf('_')), w = +k.slice(k.lastIndexOf('_') + 1);
      if (p[1]) { issues.push([rec.sku_id, r, 'bad_value', m + ' W' + w + ': ' + p[1]]); rec.issues.push('bad_value'); }
      weekly.push({ sku_id: rec.sku_id, nomat: rec.nomat, article_code: rec.article_code, measure: m, week: w, qty: p[0] });
      rec[m + '_w' + w] = p[0];
    });
    if (oiGroup && oiGroup.total !== null) rec.order_in_week_total = parseNumber(g.get(r, oiGroup.total))[0];
  }
  rows.forEach(function (x) {
    var hc = x.article_code ? classLookup()[x.article_code] : null;
    x.hq_class = hc ? hc.hq_class : null; x.doi_target_days = hc ? hc.doi_target_days : null;
    if (!hc) { issues.push([x.sku_id, x.source_row - 1, 'no_hq_class', 'kelas HQ per ' + state.cls.asof]); x.issues.push('no_hq_class'); }
  });
  rows.forEach(function (x) {
    var oi = x.order_in || 0, orig = x.forecast_hq_orig, rev = x.forecast_hq_rev, r0 = x.source_row - 1;
    if (oi > 0 && !orig && !rev) { issues.push([x.sku_id, r0, 'no_hq_forecast', 'order in ' + n(oi)]); x.issues.push('no_hq_forecast'); }
    if (x.gap_vs_forecast !== undefined && x.gap_vs_forecast !== null && orig !== undefined && orig !== null) {
      var calc = (x.opening_stock || 0) + (x.actual_tp_to_wh || 0) - orig;
      if (Math.abs(calc - x.gap_vs_forecast) > 1) { issues.push([x.sku_id, r0, 'gap_check_failed', 'hitung ' + n(calc) + ', laporan ' + n(x.gap_vs_forecast)]); x.issues.push('gap_check_failed'); }
    }
    var has = [1, 2, 3, 4, 5].some(function (w) { return x['order_in_w' + w] !== undefined; });
    if (has) {
      var ws = [1, 2, 3, 4, 5].reduce(function (a, w) { return a + (x['order_in_w' + w] || 0); }, 0);
      x.order_in_week_sum = ws;
      if (Math.abs(ws - oi) > 1) {
        var tot = x.order_in_week_total;
        issues.push([x.sku_id, r0, 'weekly_sum_mismatch', 'W1–W5 ' + n(ws) + (tot !== undefined && tot !== null ? ', Total blok OI ' + n(tot) : '') + ', Order in bulanan ' + n(oi)]);
        x.issues.push('weekly_sum_mismatch');
      }
    }
  });
  return { rows: rows, weekly: weekly, issues: issues };
}

/* ---------- sample (simulated) so the page opens in a working state ---------- */
var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, aug: 8, agu: 8, ags: 8, agt: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, des: 12 };
var MON_ID = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
function monthLabel(m) { return m ? MON_ID[+m.slice(5, 7)] + ' ' + m.slice(2, 4) : '–'; }
function addMonths(m, k) { var y = +m.slice(0, 4), mo = +m.slice(5, 7) - 1 + k; y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12; return y + '-' + (mo < 9 ? '0' : '') + (mo + 1); }
function lastDay(m) { var y = +m.slice(0, 4), mo = +m.slice(5, 7), d = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return m + '-' + d; }
function guessMonth(text) {
  var re = /(jan|feb|mar|apr|may|mei|jun|jul|aug|agu|ags|agt|sep|oct|okt|nov|dec|des)[a-z]*[\s_\-.']*(20\d{2}|\d{2})(?!\d)/gi, m, last = null;
  while ((m = re.exec(text))) last = m;
  if (!last) return null;
  var y = last[2].length === 2 ? 2000 + +last[2] : +last[2], mo = MONTHS[last[1].toLowerCase().slice(0, 3)];
  return y + '-' + (mo < 10 ? '0' : '') + mo;
}
function label(f) { for (var i = 0; i < FIELDS.length; i++) if (FIELDS[i][0] === f) return FIELDS[i][1]; return f; }

/* ---------- SKU class (built-in, replaceable) ---------- */
function builtinClass() {
  return { asof: CLASS_BUILTIN.asof, source: CLASS_BUILTIN.source, rows: CLASS_BUILTIN.rows.map(function (r) { var o = {}; CLASS_BUILTIN.cols.forEach(function (c, i) { o[c] = r[i]; }); return o; }) };
}
var _clsMap = null, _clsFor = null;
function classLookup() {
  if (_clsFor !== state.cls) { _clsMap = {}; state.cls.rows.forEach(function (r) { _clsMap[r.article_code] = r; }); _clsFor = state.cls; }
  return _clsMap;
}
/* ---------- Forecast HQ file (Summary Forecast <Mon YYYY>, one month per file) ---------- */
// Columns: No, Article Code, Nomat, Brand, Category, Description, NW (kg/ctn), Original Sales Forecast Qty(ctn) / NW (Ton),
// Sales Forecast (Qty) W1..W4, Sales Forecast (Ton) W1..W4, Sales Forecast per Zone (ctn) Zone 01..09, Ecomm, TOTAL, then per Zone (ton).
var FC_FIELDS = [
  ['nomat', 'Nomat', /nomat|nomor\s*material|material\s*(no|number)/], ['article_code', 'Kode artikel', /article/], ['brand', 'Brand', /brand/], ['category', 'Kategori', /categor/],
  ['description', 'Deskripsi', /descr/], ['net_weight_kg', 'Berat bersih (kg/karton)', /\bnw\b.*kg|kg\s*\/\s*ctn/],
  ['forecast_qty_ctn', 'Forecast HQ (karton)', /qty\s*\(?ctn|original.*qty/]
];
function fcSheetScore(g) {
  var t = '';
  for (var r = 0; r < Math.min(15, g.rows); r++) for (var c = 0; c < Math.min(30, g.cols); c++) { var v = g.get(r, c); if (v !== null) t += ' ' + v; }
  t = norm(t);
  return (/article\s*code/.test(t) ? 2 : 0) + (/forecast/.test(t) ? 2 : 0) + (/zone/.test(t) ? 1 : 0);
}
function parseForecastGrid(g) {
  var anchor = -1, codeCol = -1;
  for (var r = 0; r < Math.min(40, g.rows) && anchor < 0; r++) for (var c = 0; c < Math.min(30, g.cols); c++) if (/article\s*code/.test(norm(g.get(r, c)))) { anchor = r; codeCol = c; break; }
  if (anchor < 0) return { error: 'Tidak ada kolom "Article Code".' };
  var first = anchor + 1;
  while (first < Math.min(anchor + 10, g.rows) && !looksLikeCode(g.get(first, codeCol))) first++;
  var lo = Math.max(0, anchor - 3), mergeAt = {};
  g.merges.forEach(function (m) { for (var rr = m.s.r; rr <= m.e.r; rr++) for (var cc = m.s.c; cc <= m.e.c; cc++) mergeAt[rr + ',' + cc] = g.get(m.s.r, m.s.c); });
  var cell = function (r, c) { var v = g.get(r, c); if ((v === null || v === '') && (r + ',' + c) in mergeAt) v = mergeAt[r + ',' + c]; return norm(v); };
  // Leaf headers sit on the last header row; group labels ("SalesForecast (Qty)", "... per Zone (ctn)") on the rows above.
  // W1..W4 and Zone01..TOTAL runs take the group label found anywhere over their span, so merged, centred or
  // left-aligned labels all work, and a repeated run (the ton copy) gets its own label.
  var leafRow = first - 1, leafOf = function (c) { return cell(leafRow, c); };
  var labelIn = function (a, b) {
    for (var r = lo; r < leafRow; r++) for (var c = a; c <= b; c++) { if (c <= codeCol) continue; var v = cell(r, c); if (v && !/^mill\b|summary forecast/.test(v)) return v; }
    return '';
  };
  var headers = {}, c2 = 0;
  while (c2 < g.cols) {
    var leaf = leafOf(c2), end = c2, kind = null;
    if (/^w\s*1\b/.test(leaf)) { kind = 'w'; while (end + 1 < g.cols && /^w\s*[2-5]\b/.test(leafOf(end + 1))) end++; }
    else if (/^zone\s*0?1\b/.test(leaf)) { kind = 'z'; while (end + 1 < g.cols && /zone|ecomm|total/.test(leafOf(end + 1)) && !/^zone\s*0?1\b/.test(leafOf(end + 1))) { end++; if (/total/.test(leafOf(end))) break; } }
    if (kind) {
      var lab = labelIn(c2, end);
      for (var k = c2; k <= end; k++) headers[k] = lab ? [lab, leafOf(k)] : [leafOf(k)];
      c2 = end + 1; continue;
    }
    var parts = [];
    for (var r2 = lo; r2 <= leafRow; r2++) { var v = cell(r2, c2); if (r2 < leafRow && (c2 < codeCol || /^mill\b|summary forecast/.test(v))) continue; if (v && parts.indexOf(v) < 0) parts.push(v); }
    if (parts.length) headers[c2] = parts;
    c2++;
  }
  var cols = {}, weekly = {}, zones = {}, zoneTotal = null, unmapped = {};
  Object.keys(headers).forEach(function (k) {
    var c = +k, parts = headers[c], full = parts.join(' | '), leaf = parts[parts.length - 1];
    if (/\bton\b|\(ton\)/.test(full) && !/kg/.test(full)) { unmapped[c] = full + ' (ton, dilewati)'; return; }
    var wk = /^(?:w|wk|week|minggu)\s*\.?\s*([1-5])\b/.exec(leaf);
    if (wk && /qty|ctn|forecast/.test(full)) { weekly['w' + wk[1]] = c; return; }
    if (/zone|ecomm/.test(full) && /zone|ecomm|total/.test(leaf)) {
      if (/total/.test(leaf)) { zoneTotal = c; return; }
      var z = leaf.replace(/\s+/g, ' ').replace(/zone\s*0?/, 'zone_').replace(/[^a-z0-9_]+/g, '_').replace(/_+$/, '');
      zones[z] = c; return;
    }
    for (var i = 0; i < FC_FIELDS.length; i++) if (!(FC_FIELDS[i][0] in cols) && FC_FIELDS[i][2].test(full)) { cols[FC_FIELDS[i][0]] = c; return; }
    if (!/^no\.?$/.test(full)) unmapped[c] = full;
  });
  if (!('article_code' in cols)) cols.article_code = codeCol;
  var rows = [], issues = [], seen = {};
  for (var r3 = first; r3 < g.rows; r3++) {
    var cv = g.get(r3, cols.article_code);
    if (!looksLikeCode(cv)) continue;
    var code = cleanCode(cv), nv = cols.nomat !== undefined ? g.get(r3, cols.nomat) : null;
    var nomat = looksLikeCode(nv) ? cleanCode(nv) : null, key = nomat || code;
    if (seen[key] !== undefined) { issues.push([key, r3, 'duplicate_code', 'juga di baris ' + (seen[key] + 1)]); continue; }
    seen[key] = r3;
    var o = { sku_id: key, nomat: nomat, article_code: code, source_row: r3 + 1, issues: [] };
    if (!nomat) { issues.push([key, r3, 'no_nomat', 'memakai Article Code sebagai kunci']); o.issues.push('no_nomat'); }
    ['brand', 'category', 'description'].forEach(function (f) { var x = cols[f] !== undefined ? g.get(r3, cols[f]) : null; o[f] = x === null ? null : String(x).trim(); });
    var num = function (c, label) { if (c === undefined || c === null) return null; var p = parseNumber(g.get(r3, c)); if (p[1]) { issues.push([code, r3, 'bad_value', label + ': ' + p[1]]); o.issues.push('bad_value'); } return p[0]; };
    o.net_weight_kg = num(cols.net_weight_kg, 'NW');
    o.forecast_qty_ctn = num(cols.forecast_qty_ctn, 'Qty');
    Object.keys(weekly).sort().forEach(function (w) { o['fc_' + w + '_ctn'] = num(weekly[w], w.toUpperCase()); });
    Object.keys(zones).forEach(function (z) { o[z + '_ctn'] = num(zones[z], z); });
    o.zone_total_ctn = num(zoneTotal, 'Total zona');
    var hc = classLookup()[code];
    o.hq_class = hc ? hc.hq_class : null; o.doi_target_days = hc ? hc.doi_target_days : null;
    if (!hc) { issues.push([code, r3, 'no_hq_class', 'kelas HQ per ' + state.cls.asof]); o.issues.push('no_hq_class'); }
    var ws = Object.keys(weekly).reduce(function (a, w) { return a + (o['fc_' + w + '_ctn'] || 0); }, 0);
    if (Object.keys(weekly).length && o.forecast_qty_ctn !== null && Math.abs(ws - o.forecast_qty_ctn) > 2) { issues.push([code, r3, 'fc_week_mismatch', 'W ' + n(ws) + ', total ' + n(o.forecast_qty_ctn)]); o.issues.push('fc_week_mismatch'); }
    if (o.zone_total_ctn !== null && o.forecast_qty_ctn !== null && Math.abs(o.zone_total_ctn - o.forecast_qty_ctn) > 2) { issues.push([code, r3, 'fc_zone_mismatch', 'zona ' + n(o.zone_total_ctn) + ', total ' + n(o.forecast_qty_ctn)]); o.issues.push('fc_zone_mismatch'); }
    rows.push(o);
  }
  if (!('forecast_qty_ctn' in cols)) return { error: 'Kolom Qty (ctn) forecast tidak ditemukan.' };
  return { lay: { fc: true, anchor: anchor, firstData: first, headers: headers, columns: cols, weekly: weekly, zones: zones, zoneTotal: zoneTotal, unmapped: unmapped }, res: { rows: rows, weekly: [], issues: issues } };
}
function fcVersion(name) { return /\badj|revis|\brev\b/i.test(name) ? 'adj' : 'orig'; }
function machMapFromWorkbook(wb) {
  var map = {}, cnt = 0;
  wb.SheetNames.forEach(function (nm) {
    var rows = XLSX.utils.sheet_to_json(wb.Sheets[nm], { header: 1, defval: null, blankrows: false });
    for (var r = 0; r < Math.min(15, rows.length); r++) {
      var row = (rows[r] || []).map(function (c) { return c === null ? '' : String(c).trim().toLowerCase(); });
      var cm = row.indexOf('material'), cs = row.indexOf('mesin');
      if (cm < 0 || cs < 0 || row.some(function (c) { return /order\s*in/.test(c); })) continue;
      for (var k = r + 1; k < rows.length; k++) { var mat = rows[k][cm], ms = rows[k][cs]; if (mat === null || ms === null) continue; mat = String(mat).replace(/\.0+$/, '').trim(); if (!/^\d{6,}$/.test(mat) || !String(ms).trim()) continue; if (!map[mat]) cnt++; map[mat] = String(ms).trim(); }
      break;
    }
  });
  return cnt >= 3 ? map : null;
}
var GENERIC_TYPES = ['JRT', 'Kitchen Towel', 'Coreless', 'SRT', 'Lfold', 'Travel Pack', 'Pop Up dan HBT', 'Facial Box', 'Kiloan', 'Softpack Kecil', 'Softpack Besar', 'M-Fold', 'Napkin Luncheon', 'Dinner', 'Coctail', 'Handky', 'Bottompull'];
var MACH_ALIAS = { 'l-fold': 'Lfold', 'softpack bsr': 'Softpack Besar', 'softpack kcl': 'Softpack Kecil', 'k-towel': 'Kitchen Towel', 'luncheon': 'Napkin Luncheon', 'cocktail': 'Coctail', 'popup': 'Pop Up dan HBT', 'pop up': 'Pop Up dan HBT', 'travelpack': 'Travel Pack', 'mfold': 'M-Fold' };
var MACH_GUESS = [[/kitchen|k-?towel|\btowel\b/i, 'Kitchen Towel'], [/\bjrt\b|jumbo/i, 'JRT'], [/coreless/i, 'Coreless'], [/luncheon|napkin|serbet/i, 'Napkin Luncheon'], [/dinner/i, 'Dinner'], [/cocktail|coctail/i, 'Coctail'], [/handk|hanky/i, 'Handky'], [/m-?fold|multifold|sixfold/i, 'M-Fold'], [/l-?fold/i, 'Lfold'], [/bottom\s*pull/i, 'Bottompull'], [/pop\s*-?up|hbt/i, 'Pop Up dan HBT'], [/travel/i, 'Travel Pack'], [/kiloan|\bkg\b/i, 'Kiloan'], [/\bbox\b/i, 'Facial Box'], [/soft\s*-?pack/i, 'Softpack Besar'], [/toilet|\broll\b/i, 'SRT']];
function guessMachine(name) { for (var i = 0; i < MACH_GUESS.length; i++) if (MACH_GUESS[i][0].test(name || '')) return MACH_GUESS[i][1]; return null; }
state.cls = builtinClass();
