// Google Apps Script — IMM Dashboard data entry endpoint
// Paste this into a new Apps Script project, deploy as a Web App,
// then copy the Web App URL into APPS_SCRIPT_URL in index.html.
//
// It writes data-entry rows into the "DataEntry" tab of the Google Sheet.
// The local dashboard server polls that tab every 30s and applies changes.

const SHEET_ID = '1dKiGDeXHWayealgvjLAY9alvsD7LPDX3CYltx7WiIzA';

// Columns in DataEntry:
// A: Machine Name, B: Mold Name, C: Actual Cavity, D: Running Cavity,
// E: Rejection, F: Load/Unload (min), G: Maintenance (min)

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const sheet = ss.getSheetByName('DataEntry');

    // Machine name can come from mold/rejection entries ("machine")
    // or from breakdown entries ("bdMachine").
    const machine = (data.machine || data.bdMachine || '').trim();
    if (!machine) throw new Error('No machine specified');

    // Find the machine's row (column A)
    const values = sheet.getDataRange().getValues();
    let rowIndex = -1;
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][0]).trim() === machine) { rowIndex = i + 1; break; }
    }
    if (rowIndex === -1) {
      sheet.appendRow([machine, '', '', '', '', '', '']);
      rowIndex = sheet.getLastRow();
    }

    // Mold name -> column B
    if (data.moldName !== undefined) {
      sheet.getRange(rowIndex, 2).setValue(data.moldName);
    }
    // Actual cavity -> column C
    if (data.actualCt !== undefined && data.actualCt !== null && data.actualCt !== '') {
      sheet.getRange(rowIndex, 3).setValue(data.actualCt);
    }
    // Running cavity -> column D
    if (data.runningCt !== undefined && data.runningCt !== null && data.runningCt !== '') {
      sheet.getRange(rowIndex, 4).setValue(data.runningCt);
    }
    // Rejection -> column E
    if (data.rejection !== undefined && data.rejection !== null && data.rejection !== '') {
      sheet.getRange(rowIndex, 5).setValue(data.rejection);
    }
    // Breakdown time -> column F (Load/Unload) or G (Maintenance)
    if (data.bdType && data.bdMinutes !== undefined && data.bdMinutes !== null) {
      if (data.bdType === 'Load/Unload') sheet.getRange(rowIndex, 6).setValue(data.bdMinutes);
      else if (data.bdType === 'Maintenance') sheet.getRange(rowIndex, 7).setValue(data.bdMinutes);
    }

    return ContentService.createTextOutput(JSON.stringify({ ok: true }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function doGet(e) {
  try {
    // Serve the live-state snapshot (written by sheet-sync to the "State" tab).
    // The public link fetches this for near-instant live data.
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const sheet = ss.getSheetByName('State');
    if (!sheet) throw new Error('State sheet not found');
    const value = sheet.getRange('A1').getValue();
    if (!value) throw new Error('State empty');
    return ContentService.createTextOutput(String(value))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
