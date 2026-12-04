/**
 * LES Ecology Center - Event Dashboard Google Apps Script
 *
 * Deployment: Deploy as a web app accessible to anyone with the link
 */

const TRACKER_SHEET_ID = '1EKZHAAlNOPPQEgxDgR7IMBKXWY5aR3VEURl4crImsrY';
// The events tab. Rename it to "Events" whenever you like; until then the
// old "2026" name still works.
const SHEET_NAME = 'Events';
const OLD_SHEET_NAMES = ['2026'];
const REPORTING_SHEET_ID = '1RqQl5Wx-DUhMDQwTk2APz0VulodV3FaS51Y9WGuYwAs';

function eventsSheet_(spreadsheet) {
  const names = [SHEET_NAME].concat(OLD_SHEET_NAMES);
  for (const name of names) {
    const sheet = spreadsheet.getSheetByName(name);
    if (sheet) return sheet;
  }
  return null;
}

/**
 * GET endpoint: Retrieve all events, impact metrics, or per-event metrics
 */
function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'getImpactMetrics') {
    const metrics = getImpactMetrics(e.parameter.month, e.parameter.year);
    return ContentService.createTextOutput(JSON.stringify(metrics)).setMimeType(ContentService.MimeType.JSON);
  }

  if (e && e.parameter && e.parameter.action === 'getEventMetrics') {
    const metrics = getEventMetrics(e.parameter.eventName, e.parameter.eventType);
    return ContentService.createTextOutput(JSON.stringify(metrics)).setMimeType(ContentService.MimeType.JSON);
  }

  if (e && e.parameter && e.parameter.action === 'syncEvent') {
    const event = JSON.parse(e.parameter.data || '{}');
    return handleSyncEvent({ event });
  }

  if (e && e.parameter && e.parameter.action === 'syncBrief') {
    const brief = JSON.parse(e.parameter.data || '{}');
    return handleSyncBrief({ brief });
  }

  if (e && e.parameter && e.parameter.action === 'deleteEvent') {
    const name = e.parameter.name || '';
    const id = e.parameter.id || '';
    return handleDeleteEvent(name, id);
  }

  if (e && e.parameter && e.parameter.action === 'createEventbriteEvent') {
    const data = JSON.parse(e.parameter.data || '{}');
    return handleCreateEventbriteEvent(data);
  }

  try {
    const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
    const sheet = eventsSheet_(spreadsheet);

    if (!sheet) {
      return ContentService.createTextOutput(JSON.stringify({
        error: `Sheet "${SHEET_NAME}" (or "${OLD_SHEET_NAMES.join('", "')}") not found`
      })).setMimeType(ContentService.MimeType.JSON);
    }

    const tz = spreadsheet.getSpreadsheetTimeZone();
    let data = sheet.getDataRange().getValues();
    const headers = data[0];

    // Auto-remove duplicate rows before returning events
    const deleted = dedupeSheetRows(sheet, data, headers);
    if (deleted > 0) data = sheet.getDataRange().getValues();

    // Check the actual name column ("Column 1"), not column 0 -- the name may
    // not be the first column (e.g. after an Event ID column was inserted).
    const nameColIdx = Math.max(findColumnIndex(headers, 'Event Name'), 0);
    const idColIdx = findColumnIndex(headers, 'Event ID');
    const ownerColIdx = findColumnIndex(headers, 'Owner');
    const dateColIdx = findColumnIndex(headers, 'Date');
    const events = [];
    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      if (!String(row[nameColIdx] || '').trim()) {
        // Blank Event Name. Previously EVERY such row was skipped, so a real
        // event whose name simply wasn't filled in vanished from the dashboard
        // completely. Surface the ones that are clearly real events -- they have
        // an Event ID plus an owner or a date -- under a placeholder name so they
        // show up and can be named, instead of silently disappearing. Truly empty
        // or stray rows (no ID, or no owner and no date) are still skipped.
        const idVal = idColIdx !== -1 ? String(row[idColIdx] || '').trim() : '';
        const ownerVal = ownerColIdx !== -1 ? String(row[ownerColIdx] || '').trim() : '';
        const dateVal = dateColIdx !== -1 ? String(row[dateColIdx] || '').trim() : '';
        if (!idVal || (!ownerVal && !dateVal)) continue;
        row[nameColIdx] = '(Unnamed event ' + idVal + ')';
      }
      const event = parseEventRow(row, headers, tz);
      if (event) events.push(event);
    }

    const response = {
      success: true,
      count: events.length,
      events: events,
      briefs: readBriefs(spreadsheet),
      lastSync: new Date().toISOString()
    };
    if (events.length === 0) {
      response.debug = {
        rowCount: data.length - 1,
        headers: headers,
        firstDataRow: data.length > 1 ? data[1] : null
      };
    }
    return ContentService.createTextOutput(JSON.stringify(response)).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * POST endpoint: Handle task updates, task creation to Chat, and metrics saving
 */
function doPost(e) {
  try {
    const payload = JSON.parse(e.postData.contents);
    const action = e.parameter.action;

    if (action === 'createTasks') {
      return handleCreateTasks(payload);
    }

    if (action === 'saveMetrics') {
      return handleSaveMetrics(payload);
    }

    if (action === 'syncEvent') {
      return handleSyncEvent(payload);
    }

    if (action === 'createEventbriteEvent') {
      return handleCreateEventbriteEvent(payload);
    }

    const { eventName, taskField, value } = payload;

    if (!eventName || !taskField) {
      throw new Error('Missing required fields: eventName, taskField');
    }

    const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
    const sheet = eventsSheet_(spreadsheet);
    const data = sheet.getDataRange().getValues();
    const headers = data[0];

    const nameColIdx2 = Math.max(findColumnIndex(headers, 'Event Name'), 0);
    let eventRow = -1;
    const needle2 = String(eventName).trim().toLowerCase();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][nameColIdx2]).trim().toLowerCase() === needle2) {
        eventRow = i;
        break;
      }
    }

    if (eventRow === -1) throw new Error(`Event "${eventName}" not found`);

    let taskCol = -1;
    for (let j = 0; j < headers.length; j++) {
      if (headers[j] === taskField) {
        taskCol = j;
        break;
      }
    }

    if (taskCol === -1) throw new Error(`Task field "${taskField}" not found`);

    sheet.getRange(eventRow + 1, taskCol + 1).setValue(value);

    return ContentService.createTextOutput(JSON.stringify({
      success: true,
      message: `Updated ${taskField} for ${eventName}`,
      timestamp: new Date().toISOString()
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Read per-event metrics from the reporting spreadsheet (form responses)
 */
function getEventMetrics(eventName, eventType) {
  try {
    if (!eventName) return { error: 'eventName required' };

    const spreadsheet = SpreadsheetApp.openById(REPORTING_SHEET_ID);
    const normalizedType = String(eventType || '').toUpperCase().replace(/\s+/g, '_');

    let sheetName = '';
    if (['FIELD_TRIP', 'PUBLIC_VOLUNTEER_EVENT', 'PRIVATE_VOLUNTEER_EVENT', 'WORKDAY'].includes(normalizedType)) {
      sheetName = 'Volunteer Activities';
    } else if (['PUBLIC_PROGRAM', 'TABLING', 'WORKSHOP'].includes(normalizedType)) {
      sheetName = 'Workshop/Outreach';
    }

    // If type unknown, search both sheets
    const sheetsToSearch = sheetName ? [sheetName] : ['Volunteer Activities', 'Workshop/Outreach'];

    for (const name of sheetsToSearch) {
      const sheet = spreadsheet.getSheetByName(name);
      if (!sheet) continue;

      const data = sheet.getDataRange().getValues();
      const headers = data[0];

      for (let i = 1; i < data.length; i++) {
        const row = data[i];
        const titleIdx = findColumnIndex(headers, 'Workshop/Event Title');
        if (titleIdx === -1) continue;
        const rowTitle = String(row[titleIdx] || '').toLowerCase().trim();
        if (!rowTitle.includes(eventName.toLowerCase().trim())) continue;

        if (name === 'Volunteer Activities') {
          return {
            volunteers: Number(row[findColumnIndex(headers, 'Number of tree care volunteers')]) || 0,
            trees: Number(row[findColumnIndex(headers, 'Number of trees cared for')]) || 0,
            hours: Number(row[findColumnIndex(headers, 'Length of tree care event in hours')]) || 0,
            compost: Number(row[findColumnIndex(headers, 'Compost collected (lbs)')]) || 0,
            source: 'reporting_sheet'
          };
        } else {
          return {
            participants: Number(row[headers.indexOf('Number of Participants')]) || 0,
            hours: Number(row[headers.indexOf('Length of Activity/Events (in hours)')]) || 0,
            source: 'reporting_sheet'
          };
        }
      }
    }

    return { notFound: true };

  } catch (error) {
    Logger.log('Error in getEventMetrics: ' + error);
    return { error: error.toString() };
  }
}

/**
 * Save manually entered metrics to the reporting spreadsheet
 */
function handleSaveMetrics(metricsData) {
  try {
    const { eventName, eventDate, eventType, metrics, owner } = metricsData;

    if (!eventName || !eventDate || !eventType || !metrics) {
      throw new Error('Missing required fields');
    }

    const spreadsheet = SpreadsheetApp.openById(REPORTING_SHEET_ID);
    const normalizedType = String(eventType).toUpperCase().replace(/\s+/g, '_');
    let sheetName = '';

    if (['FIELD_TRIP', 'PUBLIC_VOLUNTEER_EVENT', 'PRIVATE_VOLUNTEER_EVENT', 'WORKDAY'].includes(normalizedType)) {
      sheetName = 'Volunteer Activities';
    } else if (['PUBLIC_PROGRAM', 'TABLING', 'WORKSHOP'].includes(normalizedType)) {
      sheetName = 'Workshop/Outreach';
    }

    if (!sheetName) throw new Error(`Unknown event type: ${eventType}`);

    const sheet = spreadsheet.getSheetByName(sheetName);
    if (!sheet) throw new Error(`Sheet "${sheetName}" not found in reporting spreadsheet`);

    const headerRow = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];

    const allData = sheet.getDataRange().getValues();
    let eventRow = -1;
    for (let i = 1; i < allData.length; i++) {
      if (String(allData[i][0]).toLowerCase().includes(eventName.toLowerCase())) {
        eventRow = i;
        break;
      }
    }

    if (eventRow === -1) {
      const emptyRow = new Array(sheet.getLastColumn()).fill('');
      sheet.appendRow(emptyRow);
      eventRow = sheet.getLastRow() - 1;
    }

    const metricsMapping = {
      'Volunteer Activities': {
        'Date': eventDate,
        'Workshop/Event Title': eventName,
        'Number of tree care volunteers': metrics.volunteers || 0,
        'Number of trees cared for': metrics.trees || 0,
        'Length of tree care event in hours': metrics.hours || 0,
        'Compost collected (lbs)': metrics.compost || 0
      },
      'Workshop/Outreach': {
        'Date': eventDate,
        'Workshop/Event Title': eventName,
        'Number of Participants': metrics.participants || 0,
        'Length of Activity/Events (in hours)': metrics.hours || 0
      }
    };

    const rowMapping = metricsMapping[sheetName];
    for (const [columnName, value] of Object.entries(rowMapping)) {
      const colIndex = headerRow.indexOf(columnName);
      if (colIndex !== -1) {
        sheet.getRange(eventRow + 1, colIndex + 1).setValue(value);
      }
    }

    if (owner) {
      const ownerColIndex = headerRow.findIndex(h =>
        String(h).toLowerCase().includes('owner') || String(h).toLowerCase().includes('name')
      );
      if (ownerColIndex !== -1) {
        sheet.getRange(eventRow + 1, ownerColIndex + 1).setValue(owner);
      }
    }

    return ContentService.createTextOutput(JSON.stringify({
      success: true,
      message: `Metrics saved for ${eventName}`,
      timestamp: new Date().toISOString()
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Sync event from dashboard to spreadsheet
 */
function handleSyncEvent(eventData) {
  try {
    const { event } = eventData;

    if (!event || !event.name) {
      throw new Error('Missing event name');
    }

    const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
    const sheet = eventsSheet_(spreadsheet);
    const data = sheet.getDataRange().getValues();
    const headers = data[0];

    // Ensure Event ID column exists; create it if missing
    let idColIdx = findColumnIndex(headers, 'Event ID');
    if (idColIdx === -1) {
      idColIdx = headers.length;
      sheet.getRange(1, idColIdx + 1).setValue('Event ID');
      headers.push('Event ID');
    }

    // Ensure the newer task columns exist so their checkboxes actually persist.
    // Without these, coordConfirm/scouting/equipment had no home in the sheet and
    // reverted to "No" on every refresh. Names must match those read in parseEventRow.
    ['Coordinator Confirmed', 'Scouting Completed', 'Equipment Reserved', 'Tree Set'].forEach(colName => {
      if (findColumnIndex(headers, colName) === -1) {
        sheet.getRange(1, headers.length + 1).setValue(colName);
        headers.push(colName);
      }
    });

    const nameColIdx = Math.max(findColumnIndex(headers, 'Event Name'), 0);
    const dateColIdx = findColumnIndex(headers, 'Date');
    let eventRow = -1;
    // Match by ID column first (any numeric ID, not just 26XXX)
    if (event.id && idColIdx !== -1) {
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][idColIdx]).trim() === String(event.id)) { eventRow = i; break; }
      }
    }
    // Fall back to matching by name AND date. We only reach here when the
    // event's ID matched no existing row -- a brand-new event (whose client-side
    // temp id the sheet hasn't replaced yet) or a legacy row with no Event ID.
    // The OLD code matched ANY same-named row, which let a new event silently
    // overwrite a DIFFERENT event that merely shared its name: a new "Summer
    // Canopy Care" on 7/25 clobbered the existing one on 7/6 -- keeping its
    // row/ID but replacing the date -- so the 7/6 event vanished. Requiring the
    // date to match too means a same-name event on a different date is appended
    // as its own row instead of destroying the other one.
    if (eventRow === -1 && event.name) {
      const needle = String(event.name).trim().toLowerCase();
      const tz = spreadsheet.getSpreadsheetTimeZone();
      const wantDate = toDateKey(event.date, tz);
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][nameColIdx]).trim().toLowerCase() !== needle) continue;
        const rowDate = dateColIdx !== -1 ? toDateKey(data[i][dateColIdx], tz) : '';
        if (wantDate && rowDate === wantDate) { eventRow = i; break; }
      }
    }

    // If event doesn't exist, append it
    if (eventRow === -1) {
      const newRow = new Array(headers.length).fill('');
      const assignedId = generateNextEventId(data, headers, event.date);
      const basicMap = {
        'Event ID': assignedId,
        'Event Name': event.name,
        'Owner': event.owner || '',
        'Collaboration': event.supporting || '',
        'Date': event.date || '',
        'Start Time': event.time || '',
        'End time': event.endTime || '',
        'Location': event.location || '',
        'Event Category': event.category || '',
        'Event Type': event.type || '',
        'Status': event.status || 'Planning',
        'Notes': event.notes || '',
        'Tree Set': event.treeSet || ''
      };
      const taskMap = {
        'Event Brief Created': event.brief || 'No',
        'EventBrite Created': event.eventbrite || 'No',
        'LES Calendar Event Created': event.calendar || 'No',
        'Comms Form Submitted': event.comms || 'No',
        'Coordinator Confirmed': event.coordConfirm || 'No',
        'Compost Ops Check-In': event.opsCheckin || 'No',
        'Reminder Email Sent': event.reminder || 'No',
        'Scouting Completed': event.scouting || 'No',
        'Equipment Reserved': event.equipment || 'No',
        'Activity Report Completed': event.report || 'No',
        'Tree Map Data Completed': event.treeMap || 'No',
        'Thank You Email Sent': event.thankYou || 'No'
      };
      Object.entries({ ...basicMap, ...taskMap }).forEach(([col, val]) => {
        const idx = findColumnIndex(headers, col);
        if (idx !== -1) newRow[idx] = val;
      });

      // Find the last row that actually holds an event, ignoring any trailing
      // blank or stray rows further down the sheet. getLastRow() (data.length)
      // can point far past the real events if a single stray cell exists below,
      // which is what pushed new events to the bottom with a blank gap above.
      let lastEventRow = 0;
      for (let i = 1; i < data.length; i++) {
        if (String(data[i][nameColIdx] || '').trim() !== '') lastEventRow = i;
      }

      // Insert in date order (dateColIdx is resolved once near the top)
      const newDate = event.date ? new Date(event.date) : new Date('9999-12-31');
      let insertBefore = -1;
      for (let i = 1; i <= lastEventRow; i++) {
        if (String(data[i][nameColIdx] || '').trim() === '') continue;
        const rowDate = data[i][dateColIdx] ? new Date(data[i][dateColIdx]) : new Date('9999-12-31');
        if (!isNaN(rowDate) && newDate < rowDate) { insertBefore = i + 1; break; }
      }

      // Default: place it immediately after the last real event (not after the
      // trailing blank rows). lastEventRow is a 0-based data[] index, so the
      // sheet row just below it is lastEventRow + 2.
      if (insertBefore === -1) insertBefore = lastEventRow + 2;

      // Insert a fresh row at that position and fill it -- never overwrites data.
      if (insertBefore > sheet.getMaxRows()) sheet.insertRowAfter(sheet.getMaxRows());
      else sheet.insertRowBefore(insertBefore);
      sheet.getRange(insertBefore, 1, 1, newRow.length).setValues([newRow]);
      return ContentService.createTextOutput(JSON.stringify({
        success: true,
        id: assignedId,
        message: `Event "${event.name}" created in sheet`,
        timestamp: new Date().toISOString()
      })).setMimeType(ContentService.MimeType.JSON);
    } else {
      // If this row has no ID yet, assign the next ID for its year now
      const existingId = String(data[eventRow][idColIdx] || '').trim();
      const rowId = existingId || generateNextEventId(data, headers, dateColIdx !== -1 ? data[eventRow][dateColIdx] : event.date);
      if (!existingId && idColIdx !== -1) {
        sheet.getRange(eventRow + 1, idColIdx + 1).setValue(rowId);
      }

      // Update basic event fields
      const basicMap = {
        'Event ID': rowId,
        'Event Name': event.name,
        'Owner': event.owner || '',
        'Collaboration': event.supporting || '',
        'Date': event.date || '',
        'Start Time': event.time || '',
        'End time': event.endTime || '',
        'Location': event.location || '',
        'Event Category': event.category || '',
        'Event Type': event.type || '',
        'Status': event.status || 'Planning',
        'Notes': event.notes || ''
      };
      // Tree Set is only written when the dashboard sends it, so an older
      // open page (which never sends it) can't wipe a picked set.
      if (event.treeSet !== undefined) basicMap['Tree Set'] = event.treeSet || '';
      Object.entries(basicMap).forEach(([colName, value]) => {
        const colIdx = findColumnIndex(headers, colName);
        if (colIdx !== -1) sheet.getRange(eventRow + 1, colIdx + 1).setValue(value);
      });

      // Update task fields by column name
      const taskMap = {
        'Event Brief Created': event.brief,
        'EventBrite Created': event.eventbrite,
        'LES Calendar Event Created': event.calendar,
        'Comms Form Submitted': event.comms,
        'Coordinator Confirmed': event.coordConfirm,
        'Compost Ops Check-In': event.opsCheckin,
        'Reminder Email Sent': event.reminder,
        'Scouting Completed': event.scouting,
        'Equipment Reserved': event.equipment,
        'Activity Report Completed': event.report,
        'Tree Map Data Completed': event.treeMap,
        'Thank You Email Sent': event.thankYou
      };
      Object.entries(taskMap).forEach(([colName, value]) => {
        if (value === undefined) return;
        const colIdx = findColumnIndex(headers, colName);
        if (colIdx !== -1) sheet.getRange(eventRow + 1, colIdx + 1).setValue(value);
      });

      return ContentService.createTextOutput(JSON.stringify({
        success: true,
        id: rowId,
        message: `Event "${event.name}" updated in sheet`,
        timestamp: new Date().toISOString()
      })).setMimeType(ContentService.MimeType.JSON);
    }

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Create a draft Eventbrite event from event + brief data
 */
function handleCreateEventbriteEvent(data) {
  try {
    const apiKey = PropertiesService.getScriptProperties().getProperty('EVENTBRITE_API_KEY');
    const orgId = PropertiesService.getScriptProperties().getProperty('EVENTBRITE_ORG_ID') || '13297911311';

    if (!apiKey) {
      return ContentService.createTextOutput(JSON.stringify({
        success: false,
        error: 'EVENTBRITE_API_KEY not set. Add it in Apps Script -> Project Settings -> Script Properties.'
      })).setMimeType(ContentService.MimeType.JSON);
    }

    const { event, brief } = data;
    const description = (brief && brief.description) || event.notes || '';

    const payload = {
      event: {
        name: { text: event.name },
        description: { text: description },
        start: { timezone: 'America/New_York', utc: event.startUtc },
        end: { timezone: 'America/New_York', utc: event.endUtc },
        currency: 'USD',
        status: 'draft',
        online_event: false
      }
    };

    if (event.location) {
      payload.event.location = {
        address: { address_1: event.location, region: 'New York', country_code: 'US' }
      };
    }

    const response = UrlFetchApp.fetch(
      'https://www.eventbriteapi.com/v3/organizations/' + orgId + '/events/',
      {
        method: 'post',
        headers: {
          'Authorization': 'Bearer ' + apiKey,
          'Content-Type': 'application/json'
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      }
    );

    const result = JSON.parse(response.getContentText());
    if (response.getResponseCode() !== 200) {
      throw new Error(result.error_description || result.detail || JSON.stringify(result));
    }

    return ContentService.createTextOutput(JSON.stringify({
      success: true,
      eventId: result.id,
      eventUrl: 'https://www.eventbrite.com/e/' + result.id
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Delete an event row from the tracker sheet.
 *
 * Prefer the unique Event ID. Matching by name (the old behavior) could never
 * find rows with a blank Event Name -- the "(Unnamed event ...)" rows -- so
 * deleting them from the dashboard did nothing and they reappeared on the next
 * sync. Deleting by ID fixes that. Every row carrying the id is removed, in case
 * a past glitch produced duplicate-id rows. Name is only a fallback when no id
 * is supplied (or no id row matched).
 */
function handleDeleteEvent(name, id) {
  try {
    const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
    const sheet = eventsSheet_(spreadsheet);
    const data = sheet.getDataRange().getValues();
    const headers = data[0];
    const nameColIdx = Math.max(findColumnIndex(headers, 'Event Name'), 0);
    const idColIdx = findColumnIndex(headers, 'Event ID');

    const wantId = String(id || '').trim();
    const wantName = String(name || '').trim().toLowerCase();
    if (!wantId && !wantName) throw new Error('Missing event id and name');

    let deleted = 0;
    if (wantId && idColIdx !== -1) {
      for (let i = data.length - 1; i >= 1; i--) {
        if (String(data[i][idColIdx] || '').trim() === wantId) { sheet.deleteRow(i + 1); deleted++; }
      }
    }
    // Fall back to a single name match only if the id matched nothing.
    if (deleted === 0 && wantName) {
      for (let i = data.length - 1; i >= 1; i--) {
        if (String(data[i][nameColIdx] || '').trim().toLowerCase() === wantName) { sheet.deleteRow(i + 1); deleted++; break; }
      }
    }

    // success stays true even when nothing matched: a row that isn't in the
    // sheet can't reappear, so the delete goal is already met. Real failures
    // (exceptions) are reported below.
    return ContentService.createTextOutput(JSON.stringify({ success: true, deleted: deleted })).setMimeType(ContentService.MimeType.JSON);
  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({ success: false, error: error.toString() })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Read the Briefs sheet into a map keyed by lower-cased event name, so the
 * dashboard can re-attach saved brief drafts on every sync. Without this the
 * "View Draft"/"View Brief" link reverted to "Create Brief" after a refresh,
 * because briefs were written but never read back. Columns: 0 Event Name,
 * 2 Status, 4 Brief Data (JSON).
 */
function readBriefs(spreadsheet) {
  const out = {};
  try {
    const sheet = spreadsheet.getSheetByName('Briefs');
    if (!sheet) return out;
    const data = sheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      const name = String(data[i][0] || '').trim();
      if (!name) continue;
      let draft = {};
      try { draft = JSON.parse(data[i][4] || '{}'); } catch (e) { draft = {}; }
      out[name.toLowerCase()] = {
        draft: draft,
        completed: String(data[i][2] || '').trim().toLowerCase() === 'completed'
      };
    }
  } catch (e) {}
  return out;
}

/**
 * Sync event brief to dedicated Briefs sheet
 */
function handleSyncBrief(briefData) {
  try {
    const { brief } = briefData;

    if (!brief || !brief.eventName) {
      throw new Error('Missing event name in brief');
    }

    const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
    let sheet = spreadsheet.getSheetByName('Briefs');

    // Create Briefs sheet if it doesn't exist
    if (!sheet) {
      sheet = spreadsheet.insertSheet('Briefs');
      const headers = [
        'Event Name',
        'Event Lead',
        'Status',
        'Date Saved',
        'Brief Data',
        'Raw Brief'
      ];
      sheet.appendRow(headers);
    }

    const data = sheet.getDataRange().getValues();
    const headers = data[0];

    // Find existing brief or create new one
    let briefRow = -1;
    for (let i = 1; i < data.length; i++) {
      if (data[i][0] === brief.eventName) {
        briefRow = i;
        break;
      }
    }

    const briefStatus = brief.eventbriefCompleted ? 'Completed' : 'Draft';
    const dateSaved = new Date().toISOString();
    const briefDataStr = JSON.stringify(brief.eventbriefDraft || {});

    if (briefRow === -1) {
      // Create new brief entry
      sheet.appendRow([
        brief.eventName,
        brief.eventLead || '',
        briefStatus,
        dateSaved,
        briefDataStr,
        briefDataStr
      ]);
    } else {
      // Update existing brief entry
      sheet.getRange(briefRow + 1, 1, 1, 6).setValues([[
        brief.eventName,
        brief.eventLead || '',
        briefStatus,
        dateSaved,
        briefDataStr,
        briefDataStr
      ]]);
    }

    return ContentService.createTextOutput(JSON.stringify({
      success: true,
      message: `Brief for "${brief.eventName}" saved to Briefs sheet`,
      timestamp: dateSaved
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Create tasks in Google Tasks
 */
function handleCreateTasks(tasks) {
  try {
    const taskList = TasksApp.getDefaultTaskList();
    let createdCount = 0;

    for (const task of tasks) {
      const dueDate = new Date(task.due);
      const newTask = taskList.addTask(task.title)
        .setNotes(`${task.notes}\n\nAssigned to: ${task.owner}`);
      if (!isNaN(dueDate)) {
        newTask.setDueDate(dueDate);
      }
      createdCount++;
    }

    return ContentService.createTextOutput(JSON.stringify({
      success: true,
      message: `Created ${createdCount} tasks in Google Tasks`
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      success: false,
      error: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Get aggregate impact metrics from the reporting spreadsheet, filtered by month/year
 */
function getImpactMetrics(month, year) {
  try {
    const spreadsheet = SpreadsheetApp.openById(REPORTING_SHEET_ID);
    let totalVolunteers = 0, totalParticipants = 0, totalTrees = 0, totalHours = 0;

    const volSheet = spreadsheet.getSheetByName('Volunteer Activities');
    if (volSheet) {
      const volData = volSheet.getDataRange().getValues();
      const volHeaders = volData[0];
      const dateIdx = findColumnIndex(volHeaders, 'Date');
      const volVolunteersIdx = findColumnIndex(volHeaders, 'Number of tree care volunteers');
      const treesIdx = findColumnIndex(volHeaders, 'Number of trees cared for');
      const volHoursIdx = findColumnIndex(volHeaders, 'Length of tree care event in hours');

      for (let i = 1; i < volData.length; i++) {
        const row = volData[i];
        if (!rowMatchesMonthYear(row[dateIdx], month, year)) continue;
        if (!rowContainsTeamMember(row)) continue;
        totalVolunteers += Number(row[volVolunteersIdx]) || 0;
        totalTrees += Number(row[treesIdx]) || 0;
        totalHours += Number(row[volHoursIdx]) || 0;
      }
    }

    const workSheet = spreadsheet.getSheetByName('Workshop/Outreach');
    if (workSheet) {
      const workData = workSheet.getDataRange().getValues();
      const workHeaders = workData[0];
      const dateIdx = findColumnIndex(workHeaders, 'Date');
      const titleIdx = findColumnIndex(workHeaders, 'Workshop/Event Title');
      const participantsIdx = workHeaders.indexOf('Number of Participants');
      const workHoursIdx = workHeaders.indexOf('Length of Activity/Events (in hours)');

      for (let i = 1; i < workData.length; i++) {
        const row = workData[i];
        if (!rowMatchesMonthYear(row[dateIdx], month, year)) continue;
        if (!rowContainsTeamMember(row)) continue;
        const title = String(row[titleIdx] || '').toLowerCase();
        const isTreeRelated = title.includes('tree') || title.includes('stc') || title.includes('stewardship');
        if (!isTreeRelated) continue;
        totalParticipants += Number(row[participantsIdx]) || 0;
        totalHours += Number(row[workHoursIdx]) || 0;
      }
    }

    return { totalVolunteers, totalParticipants, totalTrees, totalHours: Math.round(totalHours) };

  } catch (error) {
    Logger.log('Error in getImpactMetrics: ' + error);
    return { error: error.toString() };
  }
}

function rowContainsTeamMember(row) {
  const team = ['maddy', 'hadas', 'gretel'];
  return row.some(cell => {
    const val = String(cell || '').toLowerCase();
    return team.some(name => val.includes(name));
  });
}

function rowMatchesMonthYear(dateVal, month, year) {
  if (!dateVal) return false;
  const d = new Date(dateVal);
  if (isNaN(d)) return false;
  const monthNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const rowMonth = monthNames[d.getMonth()];
  const rowYear = String(d.getFullYear());
  const monthMatch = !month || month === 'All' || rowMonth === month;
  const yearMatch = !year || year === 'All' || rowYear === year;
  return monthMatch && yearMatch;
}

/**
 * Returns true for sheet IDs: a 2-digit year then the event's number in that
 * year (261 = 2026 event #1, 271 = 2027 event #1, up to event 9999).
 * Used to distinguish real sheet IDs from temporary JS hash IDs the dashboard
 * uses for events that haven't been assigned a sheet ID yet.
 */
function isSheetId(id) {
  return /^2\d\d{1,4}$/.test(String(id || ''));
}

/**
 * Two-digit year prefix ('26', '27', ...) for an event date, which may be a
 * Date, 'yyyy-MM-dd' or 'M/d/yyyy'. No usable date -> the current year.
 */
function eventIdPrefix(dateVal) {
  let year = null;
  if (dateVal instanceof Date && !isNaN(dateVal)) year = dateVal.getFullYear();
  else if (dateVal) {
    const str = String(dateVal).trim();
    const m = str.match(/^(\d{4})-/) || str.match(/\/(\d{4})\b/);
    if (m) year = parseInt(m[1], 10);
  }
  if (!year || year < 2000 || year > 2099) year = new Date().getFullYear();
  return String(year).slice(2);
}

/**
 * Returns the next ID for an event in its own year: the highest existing
 * ID with that year's prefix, plus one (2026: 261, 262 ... ; 2027: 271, 272 ...).
 */
function generateNextEventId(data, headers, dateVal) {
  const prefix = eventIdPrefix(dateVal);
  const re = new RegExp('^' + prefix + '\\d{1,4}$');
  const idColIdx = findColumnIndex(headers, 'Event ID');
  let max = 0;
  if (idColIdx !== -1) {
    for (let i = 1; i < data.length; i++) {
      const val = String(data[i][idColIdx] || '').trim();
      if (re.test(val)) {
        const n = parseInt(val.slice(2), 10);
        if (n > max) max = n;
      }
    }
  }
  return prefix + (max + 1);
}

/**
 * One-time migration: assigns 26XXX IDs to every sheet row that has a name
 * but no Event ID yet, in row order (top to bottom = chronological).
 *
 * How to run: Apps Script editor -> choose "assignMissingIds" in the function
 * dropdown -> click >> Run. Check the Execution log for a summary.
 */
function assignMissingIds() {
  const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
  const sheet = eventsSheet_(spreadsheet);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];

  const idColIdx = findColumnIndex(headers, 'Event ID');
  const nameColIdx = Math.max(findColumnIndex(headers, 'Event Name'), 0);

  if (idColIdx === -1) {
    Logger.log('No "Event ID" column found -- add a column with header "Event ID" first.');
    return;
  }

  let max = 0;
  for (let i = 1; i < data.length; i++) {
    const val = String(data[i][idColIdx] || '').trim();
    if (/^26\d{1,4}$/.test(val)) {
      const n = parseInt(val.slice(2), 10);
      if (n > max) max = n;
    }
  }

  let assigned = 0;
  for (let i = 1; i < data.length; i++) {
    const name = String(data[i][nameColIdx] || '').trim();
    const existingId = String(data[i][idColIdx] || '').trim();
    if (!name) continue;
    if (existingId) continue;
    max++;
    const newId = '26' + max;
    sheet.getRange(i + 1, idColIdx + 1).setValue(newId);
    assigned++;
    Logger.log('  ' + newId + '  ->  ' + name);
  }
  Logger.log('Done. Assigned ' + assigned + ' IDs. Highest ID is now 26' + max + '.');
}

/**
 * ONE-TIME 2027 UPDATE. Run it once from the editor (function dropdown ->
 * migrate2027 -> Run), then check the Execution log. Safe to run again.
 *  1. Renames the tentative workday holds to "STC Workday (tentative)" and
 *     puts their kind at the start of Notes ("Type: Crew day. ...").
 *  2. Gives each workday hold the field-day worksheet tree set for its date,
 *     in a "Tree Set" column (made if missing), unless one is already picked.
 *     Workdays with no worksheet of their own take the unused sets, nearest
 *     date first.
 *  3. Renumbers every 2027 event 271, 272 ... in date order (then start
 *     time, then sheet order), the way 2026 events are 261, 262 ...
 *     Attendance Matches rows are moved to the new IDs too.
 */
function migrate2027() {
  const KINDS = {
    'stc crew day (tentative)': 'Crew day',
    'stc community volunteer day (tentative)': 'Volunteer: community',
    'stc corporate volunteer day (tentative)': 'Volunteer: corporate',
    'stc volunteer day (tentative)': 'Volunteer day',
    'citizen pruner day (tentative)': 'Citizen Pruner day',
    'earth month volunteer day (tentative)': 'Anchor event (Earth Month volunteer day)',
    'city of water day (tentative)': 'Anchor event (City of Water Day)',
    'climate week volunteer day (tentative)': 'Anchor event (Climate Week volunteer day)',
    'city of forest day (tentative)': 'Anchor event (City of Forest Day)'
  };
  const WORKDAY_NAME = 'STC Workday (tentative)';
  const TREE_SET_KEYS = ["2027-01-23", "2027-02-20", "2027-03-22", "2027-03-25", "2027-03-29", "2027-04-05", "2027-04-07", "2027-04-12", "2027-04-14", "2027-04-15", "2027-04-19", "2027-04-22", "2027-04-26", "2027-04-29", "2027-05-03", "2027-05-05", "2027-05-06", "2027-05-10", "2027-05-12", "2027-05-13", "2027-05-17", "2027-05-19", "2027-05-20", "2027-05-24", "2027-05-26", "2027-05-27", "2027-06-01", "2027-06-02", "2027-06-03", "2027-06-07", "2027-06-09", "2027-06-10", "2027-06-14", "2027-06-16", "2027-06-17", "2027-06-21", "2027-06-23", "2027-06-24", "2027-06-26", "2027-06-28", "2027-06-30", "2027-07-01", "2027-07-07", "2027-07-08", "2027-07-12", "2027-07-15", "2027-07-17", "2027-07-19", "2027-07-22", "2027-07-26", "2027-07-29", "2027-08-02", "2027-08-09", "2027-08-16", "2027-08-21", "2027-08-23", "2027-08-30", "2027-09-01", "2027-09-02", "2027-09-07", "2027-09-08", "2027-09-09", "2027-09-13", "2027-09-15", "2027-09-16", "2027-09-20", "2027-09-22", "2027-09-23", "2027-09-27", "2027-09-29", "2027-09-30", "2027-10-04", "2027-10-06", "2027-10-07", "2027-10-12", "2027-10-13", "2027-10-14", "2027-10-18", "2027-10-20", "2027-10-21", "2027-10-25", "2027-10-27", "2027-10-28", "2027-11-01", "2027-11-03", "2027-11-04", "2027-11-08", "2027-11-10", "2027-11-15", "2027-11-17", "2027-11-18", "2027-11-22", "2027-11-24", "2027-11-29", "2027-12-11"];

  const ss = SpreadsheetApp.openById(TRACKER_SHEET_ID);
  const sheet = eventsSheet_(ss);
  const tz = ss.getSpreadsheetTimeZone();
  const data = sheet.getDataRange().getValues();
  const headers = data[0];

  let treeCol = findColumnIndex(headers, 'Tree Set');
  if (treeCol === -1) {
    treeCol = headers.length;
    sheet.getRange(1, treeCol + 1).setValue('Tree Set');
    headers.push('Tree Set');
    for (let i = 1; i < data.length; i++) data[i].push('');
  }
  const idCol = findColumnIndex(headers, 'Event ID');
  const nameCol = findColumnIndex(headers, 'Event Name');
  const dateCol = findColumnIndex(headers, 'Date');
  const timeCol = findColumnIndex(headers, 'Start Time');
  const notesCol = findColumnIndex(headers, 'Notes');
  if ([idCol, nameCol, dateCol, notesCol].indexOf(-1) !== -1) {
    Logger.log('Missing a column (Event ID, Event Name, Date or Notes). Nothing changed.');
    return;
  }
  const set = (i, col, val) => { sheet.getRange(i + 1, col + 1).setValue(val); data[i][col] = val; };

  // 1 + 2: rename holds, kind into Notes, tree set by date.
  let renamed = 0, sets = 0;
  for (let i = 1; i < data.length; i++) {
    const dk = toDateKey(data[i][dateCol], tz);
    if (!dk || dk.slice(0, 4) !== '2027') continue;
    const nameKey = String(data[i][nameCol] || '').trim().toLowerCase();
    const kind = KINDS[nameKey];
    if (kind) {
      const notes = String(data[i][notesCol] || '');
      if (!/^Type: /.test(notes)) set(i, notesCol, 'Type: ' + kind + '. ' + notes);
      set(i, nameCol, WORKDAY_NAME);
      renamed++;
    }
    if (String(data[i][nameCol] || '').trim() === WORKDAY_NAME
        && !String(data[i][treeCol] || '').trim()
        && TREE_SET_KEYS.indexOf(dk) !== -1) {
      set(i, treeCol, dk);
      sets++;
    }
  }

  // 2b: workdays with no worksheet of their own take the sets no workday
  // uses, nearest date first. Pruning-only Citizen Pruner sets are left out.
  const PRUNING_ONLY = ['2027-01-23', '2027-02-20', '2027-06-26', '2027-07-17', '2027-08-21', '2027-12-11'];
  const usedSets = {};
  const emptyDays = [];
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][nameCol] || '').trim() !== WORKDAY_NAME) continue;
    const dk = toDateKey(data[i][dateCol], tz);
    if (!dk || dk.slice(0, 4) !== '2027') continue;
    const ts = String(data[i][treeCol] || '').trim();
    if (ts) usedSets[ts] = true; else emptyDays.push({ i: i, dk: dk });
  }
  const spareSets = TREE_SET_KEYS.filter(k => !usedSets[k] && PRUNING_ONLY.indexOf(k) === -1);
  const dayNum = (k) => new Date(k + 'T12:00:00Z').getTime() / 86400000;
  const pairs = [];
  emptyDays.forEach(d => spareSets.forEach(k => pairs.push({ d: d, k: k, gap: Math.abs(dayNum(d.dk) - dayNum(k)) })));
  pairs.sort((a, b) => (a.gap - b.gap) || (a.d.dk < b.d.dk ? -1 : a.d.dk > b.d.dk ? 1 : 0));
  const setTaken = {}, dayTaken = {};
  let spareFilled = 0;
  pairs.forEach(p => {
    if (setTaken[p.k] || dayTaken[p.d.i]) return;
    setTaken[p.k] = true; dayTaken[p.d.i] = true;
    set(p.d.i, treeCol, p.k);
    spareFilled++;
    Logger.log('  ' + p.d.dk + ' gets the ' + p.k + ' worksheet set');
  });
  emptyDays.filter(d => !dayTaken[d.i]).forEach(d => Logger.log('  ' + d.dk + ' still has no tree set'));

  // 3: renumber 2027 events in date order.
  const toMinutes = (v) => {
    if (v instanceof Date) return v.getHours() * 60 + v.getMinutes();
    const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
    if (!m) return 24 * 60;
    let h = parseInt(m[1], 10);
    if (m[3]) { h = h % 12; if (m[3].toUpperCase() === 'PM') h += 12; }
    return h * 60 + parseInt(m[2], 10);
  };
  const rows2027 = [];
  for (let i = 1; i < data.length; i++) {
    if (!String(data[i][nameCol] || '').trim()) continue;
    const dk = toDateKey(data[i][dateCol], tz);
    if (dk && dk.slice(0, 4) === '2027') {
      rows2027.push({ i: i, dk: dk, t: timeCol !== -1 ? toMinutes(data[i][timeCol]) : 0 });
    }
  }
  rows2027.sort((a, b) => a.dk < b.dk ? -1 : a.dk > b.dk ? 1 : (a.t - b.t) || (a.i - b.i));
  const idMap = {};
  rows2027.forEach((r, k) => {
    const oldId = String(data[r.i][idCol] || '').trim();
    const newId = '27' + (k + 1);
    if (oldId !== newId) set(r.i, idCol, newId);
    if (oldId) idMap[oldId] = newId;
    Logger.log('  ' + r.dk + '  ' + (oldId || '(none)') + ' -> ' + newId + '  ' + data[r.i][nameCol]);
  });

  // Keep attendance picks attached to the same events.
  let matches = 0;
  const am = ss.getSheetByName('Attendance Matches');
  if (am && am.getLastRow() > 1) {
    const amData = am.getDataRange().getValues();
    const amId = findColumnIndex(amData[0], 'Event ID');
    if (amId !== -1) {
      for (let i = 1; i < amData.length; i++) {
        const oldId = String(amData[i][amId] || '').trim();
        if (idMap[oldId] && idMap[oldId] !== oldId) {
          am.getRange(i + 1, amId + 1).setValue(idMap[oldId]);
          matches++;
        }
      }
    }
  }

  Logger.log('Done. Renamed ' + renamed + ' holds, gave ' + sets + ' workdays their own tree set and '
    + spareFilled + ' a spare one, numbered '
    + rows2027.length + ' events in 2027 (271 to 27' + rows2027.length + '), moved '
    + matches + ' attendance picks.');
}

function findColumnIndex(headers, searchTerm) {
  const target = String(searchTerm).trim().toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    if (String(headers[i]).trim().toLowerCase() === target) return i;
  }
  return -1;
}

/**
 * Parse a tracker sheet row into an event object
 */
function parseEventRow(row, headers, tz) {
  const getColumn = (name) => {
    const index = findColumnIndex(headers, name);
    return index >= 0 ? row[index] : null;
  };

  const name = getColumn('Event Name');
  if (!name) return null;

  const dateStr = getColumn('Date');
  let date = null;
  if (dateStr) {
    date = dateStr instanceof Date ? dateStr : new Date(dateStr);
  }

  tz = tz || 'America/New_York';
  const dateStrOut = date ? Utilities.formatDate(date, tz, 'yyyy-MM-dd') : null;
  const storedId = getColumn('Event ID');
  return {
    id: storedId ? Number(storedId) : hashCode(name + (dateStrOut || '')),
    name: name,
    owner: getColumn('Owner') || 'Unassigned',
    supporting: getColumn('Collaboration') || '',
    date: dateStrOut,
    time: formatSheetTime(getColumn('Start Time')),
    endTime: formatSheetTime(getColumn('End time')),
    location: getColumn('Location') || '',
    category: getColumn('Event Category') || '',
    type: getColumn('Event Type') || '',
    status: getColumn('Status') || '',
    collaboration: getColumn('Collaboration') || '',
    collaborationNotes: getColumn('Collaboration Notes/ General Notes') || '',

    brief: normalizeValue(getColumn('Event Brief Created')),
    eventbrite: normalizeValue(getColumn('EventBrite Created')),
    calendar: normalizeValue(getColumn('LES Calendar Event Created')),
    comms: normalizeValue(getColumn('Comms Form Submitted')),
    coordConfirm: normalizeValue(getColumn('Coordinator Confirmed')),

    opsCheckin: normalizeValue(getColumn('Compost Ops Check-In')),
    reminder: normalizeValue(getColumn('Reminder Email Sent')),
    scouting: normalizeValue(getColumn('Scouting Completed')),
    equipment: normalizeValue(getColumn('Equipment Reserved')),

    report: normalizeValue(getColumn('Activity Report Completed')),
    treeMap: normalizeValue(getColumn('Tree Map Data Completed')),
    thankYou: normalizeValue(getColumn('Thank You Email Sent')),

    notes: getColumn('Notes') || '',
    // Key of the field-day worksheet tree set picked for a workday
    // ('2027-03-22'), 'none', or '' for not picked.
    treeSet: treeSetKey_(getColumn('Tree Set'))
  };
}

// Sheets turns a key like "2027-12-11" into a date cell; hand it back as the key.
function treeSetKey_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return String(value || '');
}

function normalizeValue(value) {
  if (!value) return 'No';
  const str = value.toString().trim().toUpperCase();
  if (str === 'YES' || str === 'TRUE' || str === 'Y') return 'Yes';
  if (str === 'NO' || str === 'FALSE' || str === 'N') return 'No';
  if (str === 'N/A') return 'N/A';
  return 'No';
}

function formatSheetTime(val) {
  if (!val) return '';
  // Google Sheets returns time cells as Date objects
  if (val instanceof Date) {
    let h = val.getHours(), m = val.getMinutes();
    const period = h >= 12 ? 'PM' : 'AM';
    if (h === 0) h = 12;
    else if (h > 12) h -= 12;
    return `${h}:${String(m).padStart(2, '0')} ${period}`;
  }
  // Plain string like "14:00" or "2:00:00 AM" -- convert to 12-hour without seconds
  const str = String(val).trim();
  // Remove seconds if present (e.g., "2:00:00 AM" -> "2:00 AM")
  const withoutSeconds = str.replace(/:\d{2}(\s*(?:AM|PM))/i, '$1');
  if (/AM|PM/i.test(withoutSeconds)) return withoutSeconds;
  const match = str.match(/^(\d{1,2}):(\d{2})/);
  if (match) {
    let h = parseInt(match[1], 10), m = match[2];
    const period = h >= 12 ? 'PM' : 'AM';
    if (h === 0) h = 12;
    else if (h > 12) h -= 12;
    return `${h}:${m} ${period}`;
  }
  return str;
}

/**
 * Normalize a date value (Date object or string) to a 'yyyy-MM-dd' key for
 * comparison. Mirrors parseEventRow's date handling so the sync matcher and the
 * reader agree on what "the same date" means. ISO ('2026-07-25') and US
 * ('7/25/2026') strings are reformatted directly -- never routed through
 * `new Date(string)`, which would interpret them as UTC and can shift the day
 * by one once a timezone is applied.
 */
function toDateKey(value, tz) {
  if (value === null || value === undefined || value === '') return '';
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return isNaN(value.getTime()) ? '' : Utilities.formatDate(value, tz || 'America/New_York', 'yyyy-MM-dd');
  }
  const s = String(value).trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return iso[1] + '-' + pad2(iso[2]) + '-' + pad2(iso[3]);
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) return us[3] + '-' + pad2(us[1]) + '-' + pad2(us[2]);
  return s;
}

function pad2(n) {
  n = String(n);
  return n.length < 2 ? '0' + n : n;
}

/**
 * Remove duplicate rows from the tracker sheet.
 * Keeps the row that has an Event ID; if tied, keeps the last occurrence.
 * Returns the number of rows deleted.
 */
function dedupeSheetRows(sheet, data, headers) {
  const idColIdx = findColumnIndex(headers, 'Event ID');
  const nameColIdx = Math.max(findColumnIndex(headers, 'Event Name'), 0);
  const dateColIdx = findColumnIndex(headers, 'Date');

  function rowKey(row) {
    const name = String(row[nameColIdx] || '').trim().toLowerCase();
    if (!name) return null;
    const id = idColIdx !== -1 ? String(row[idColIdx] || '').trim() : '';
    const date = dateColIdx !== -1 ? String(row[dateColIdx] || '') : '';
    // Only collapse rows that are a TRUE duplicate -- identical id AND name AND
    // date. Keying by id alone would permanently delete a distinct event that
    // happens to share an Event ID with another (even on a different date).
    return (id ? id + '|' : '') + name + '|' + date;
  }

  // First pass: for each key, find the best row index to keep
  const keepIdx = {}; // key -> data[] index
  for (let i = 1; i < data.length; i++) {
    const key = rowKey(data[i]);
    if (!key) continue;
    if (!(key in keepIdx)) {
      keepIdx[key] = i;
    } else {
      const prevHasId = idColIdx !== -1 && String(data[keepIdx[key]][idColIdx] || '').trim() !== '';
      const currHasId = idColIdx !== -1 && String(data[i][idColIdx] || '').trim() !== '';
      if (!prevHasId && currHasId) keepIdx[key] = i; // prefer row with ID
      else if (!prevHasId && !currHasId) keepIdx[key] = i; // else prefer later row
    }
  }

  const keepSet = new Set(Object.values(keepIdx));

  // Delete non-kept rows from bottom to top to preserve row indices
  let deleted = 0;
  for (let i = data.length - 1; i >= 1; i--) {
    const key = rowKey(data[i]);
    if (key && !keepSet.has(i)) {
      sheet.deleteRow(i + 1);
      deleted++;
    }
  }
  return deleted;
}

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash);
}

function testGetEvents() {
  const response = doGet({});
  Logger.log(response.getContent());
}

/**
 * Logs all rows where Event Name is blank or "Event Name" placeholder.
 * Run this, then send the Execution Log output so we can identify the real names.
 */
function reportBadEvents() {
  const spreadsheet = SpreadsheetApp.openById(TRACKER_SHEET_ID);
  const sheet = eventsSheet_(spreadsheet);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];

  const get = (row, col) => col !== -1 ? String(row[col] || '').trim() : '';

  const nameIdx    = findColumnIndex(headers, 'Event Name');
  const idIdx      = findColumnIndex(headers, 'Event ID');
  const ownerIdx   = findColumnIndex(headers, 'Owner');
  const dateIdx    = findColumnIndex(headers, 'Date');
  const locationIdx= findColumnIndex(headers, 'Location');
  const categoryIdx= findColumnIndex(headers, 'Event Category');
  const typeIdx    = findColumnIndex(headers, 'Event Type');
  const notesIdx   = findColumnIndex(headers, 'Notes');
  const collabIdx  = findColumnIndex(headers, 'Collaboration Notes/ General Notes');
  const statusIdx  = findColumnIndex(headers, 'Status');

  let count = 0;
  for (let i = 1; i < data.length; i++) {
    const name = get(data[i], nameIdx);
    if (name === '' || name.toLowerCase() === 'event name') {
      count++;
      const tz = spreadsheet.getSpreadsheetTimeZone();
      const dateVal = data[i][dateIdx];
      const dateStr = dateVal instanceof Date
        ? Utilities.formatDate(dateVal, tz, 'yyyy-MM-dd')
        : String(dateVal || '');
      Logger.log([
        'Row ' + (i + 1),
        'ID='       + get(data[i], idIdx),
        'Owner='    + get(data[i], ownerIdx),
        'Date='     + dateStr,
        'Status='   + get(data[i], statusIdx),
        'Location=' + get(data[i], locationIdx),
        'Category=' + get(data[i], categoryIdx),
        'Type='     + get(data[i], typeIdx),
        'Notes='    + get(data[i], notesIdx),
        'CollabNotes=' + get(data[i], collabIdx)
      ].join(' | '));
    }
  }
  Logger.log('Total problematic rows: ' + count);
}
