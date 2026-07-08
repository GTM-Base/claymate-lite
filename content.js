/**
 * ClayMate Lite - Chrome Extension
 * Copy and paste table schemas between Clay tables
 * Free version - no cloud features, no account storage
 */

(function() {
  'use strict';

  // ===========================================
  // CONFIGURATION
  // ===========================================

  const API_BASE = 'https://api.clay.com/v3';

  // ===========================================
  // UTILITY FUNCTIONS
  // ===========================================

  /**
   * Column selection, tracked by the extension itself.
   * Clay's own selection highlight is transient (cleared as soon as focus
   * moves to this panel), so instead of scraping styling we mirror clicks on
   * header cells, which carry the field ID: id="table-header-cell-<fieldId>".
   * Plain click selects one column, cmd/ctrl/shift-click toggles more,
   * clicking into the grid clears — same feel as Clay's native selection.
   */
  const selectedColumnMap = new Map(); // fieldId -> display name

  document.addEventListener('click', (e) => {
    if (e.target.closest('#claymate-free-container')) return; // panel clicks keep selection
    const cell = e.target.closest('[data-testid="table-header-cell"]');
    if (cell && cell.id.startsWith('table-header-cell-')) {
      const fieldId = cell.id.slice('table-header-cell-'.length);
      const name = cell.querySelector('p')?.textContent?.trim() || fieldId;
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        if (selectedColumnMap.has(fieldId)) selectedColumnMap.delete(fieldId);
        else selectedColumnMap.set(fieldId, name);
      } else {
        selectedColumnMap.clear();
        selectedColumnMap.set(fieldId, name);
      }
    } else if (e.target.closest('[data-testid^="cell-"]')) {
      selectedColumnMap.clear();
    }
    // ponytail: clicks elsewhere (Clay side panels, menus) keep the selection;
    // worst case is a stale tag list until the next header/grid click.
  }, true);

  function getSelectedColumns() {
    return [...selectedColumnMap.values()];
  }

  function getSelectedColumnIds() {
    return [...selectedColumnMap.keys()];
  }

  /**
   * Extract table and view IDs from current URL
   */
  function getTableContext() {
    const url = window.location.href;
    const tableMatch = url.match(/tables\/(t_[a-zA-Z0-9]+)/);
    const viewMatch = url.match(/views\/(gv_[a-zA-Z0-9]+)/);
    const workspaceMatch = url.match(/workspaces\/(\d+)/);

    return {
      tableId: tableMatch ? tableMatch[1] : null,
      viewId: viewMatch ? viewMatch[1] : null,
      workspaceId: workspaceMatch ? workspaceMatch[1] : null,
      isTablePage: !!tableMatch
    };
  }

  /**
   * Make authenticated API request to Clay
   */
  async function clayApi(endpoint, options = {}) {
    const response = await fetch(`${API_BASE}${endpoint}`, {
      ...options,
      credentials: 'include',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'X-Clay-Frontend-Version': window.clay_version || 'unknown',
        ...options.headers
      }
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: response.statusText }));
      console.error('[ClayMate Lite] API Error:', {
        endpoint,
        status: response.status,
        error
      });
      throw new Error(error.message || `API error: ${response.status}`);
    }

    return response.json();
  }

  // ===========================================
  // SOURCE OPERATIONS
  // ===========================================

  async function fetchSourceDetails(sourceId) {
    return clayApi(`/sources/${sourceId}`);
  }

  async function createSource(workspaceId, tableId, sourceConfig) {
    const payload = {
      workspaceId: parseInt(workspaceId, 10),
      tableId,
      name: sourceConfig.name,
      type: sourceConfig.type || 'v3-action',
      typeSettings: sourceConfig.typeSettings
    };

    console.log(`[ClayMate Lite] Creating source "${sourceConfig.name}"`);

    return clayApi(`/sources`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  // ===========================================
  // SCHEMA OPERATIONS
  // ===========================================

  async function fetchFullTableData(tableId) {
    return clayApi(`/tables/${tableId}`);
  }

  async function fetchFullFieldConfigs(tableId, viewId) {
    const tableData = await fetchFullTableData(tableId);
    const tableFields = tableData.fields || tableData.table?.fields || [];

    if (!tableFields || tableFields.length === 0) {
      throw new Error('No fields found in table response');
    }

    const fields = [];
    const fieldOrder = [];

    const views = tableData.table?.views || tableData.views ||
      tableData.gridViews || tableData.table?.gridViews || [];
    const view = views.find(v => v.id === viewId);
    let viewFieldOrder = view?.fieldOrder || [];
    // Current API shape: view.fields is a map of fieldId -> { order, isVisible, ... }
    // where order is a fractional-index string (sorts lexicographically).
    if (viewFieldOrder.length === 0 && view?.fields) {
      viewFieldOrder = Object.entries(view.fields)
        .filter(([, s]) => s.isVisible !== false)
        .sort(([, a], [, b]) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
        .map(([id]) => id);
    }

    const orderedFieldIds = viewFieldOrder.length > 0
      ? viewFieldOrder
      : tableFields.map(f => f.id);

    for (const fieldId of orderedFieldIds) {
      if (fieldId === 'f_created_at' || fieldId === 'f_updated_at') continue;

      const fieldData = tableFields.find(f => f.id === fieldId);
      if (!fieldData) continue;

      fieldOrder.push(fieldId);
      fields.push({
        id: fieldId,
        name: fieldData.name,
        type: fieldData.type,
        typeSettings: fieldData.typeSettings || null
      });
    }

    console.log(`[ClayMate Lite] Fetched ${fields.length} fields`);

    // Fetch source details for source columns
    const sourceColumns = fields.filter(f => f.type === 'source');
    if (sourceColumns.length > 0) {
      for (const field of sourceColumns) {
        const sourceIds = field.typeSettings?.sourceIds || [];
        if (sourceIds.length > 0) {
          try {
            const sourceDetails = await Promise.all(
              sourceIds.map(sid => fetchSourceDetails(sid))
            );
            field.sourceDetails = sourceDetails;
          } catch (error) {
            console.warn(`[ClayMate Lite] Failed to fetch source details for "${field.name}"`);
          }
        }
      }
    }

    return { fields, fieldOrder };
  }

  /**
   * Convert schema to portable format
   */
  function schemaToPortable(fields, fieldOrder) {
    const fieldIdToIndex = {};
    fieldOrder.forEach((id, index) => {
      fieldIdToIndex[id] = index;
    });

    const fieldIdToName = {};
    fields.forEach(f => {
      fieldIdToName[f.id] = f.name;
    });

    const sourceDataRefToName = {};
    fields.forEach(f => {
      if (f.type === 'source' && f.sourceDetails) {
        f.sourceDetails.forEach(source => {
          if (source.dataFieldId) {
            sourceDataRefToName[source.dataFieldId] = f.name;
          }
        });
      }
    });

    const portableFields = fields.map((field, index) => {
      const portable = {
        index,
        name: field.name,
        type: field.type
      };

      if (field.typeSettings) {
        portable.typeSettings = transformFieldReferences(
          JSON.parse(JSON.stringify(field.typeSettings)),
          fieldIdToName,
          sourceDataRefToName
        );
      }

      if (field.type === 'source' && field.sourceDetails) {
        portable.sourceDetails = field.sourceDetails.map(source => ({
          name: source.name,
          type: source.type,
          dataFieldId: source.dataFieldId,
          typeSettings: transformFieldReferences(
            JSON.parse(JSON.stringify(source.typeSettings)),
            fieldIdToName,
            sourceDataRefToName
          )
        }));
      }

      return portable;
    });

    return {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      columnCount: fields.length,
      columns: portableFields
    };
  }

  /**
   * Transform field ID references to column names
   */
  function transformFieldReferences(obj, fieldIdToName, sourceDataRefToName = {}) {
    if (typeof obj === 'string') {
      return obj.replace(/\{\{(f_[a-zA-Z0-9_]+)\}\}/g, (match, fieldId) => {
        const fieldName = fieldIdToName[fieldId];
        if (fieldName) {
          return `{{@${fieldName}}}`;
        }
        const sourceName = sourceDataRefToName[fieldId];
        if (sourceName) {
          return `{{@source:${sourceName}}}`;
        }
        return match;
      });
    }

    if (Array.isArray(obj)) {
      return obj.map(item => transformFieldReferences(item, fieldIdToName, sourceDataRefToName));
    }

    if (obj && typeof obj === 'object') {
      const result = {};
      for (const [key, value] of Object.entries(obj)) {
        result[key] = transformFieldReferences(value, fieldIdToName, sourceDataRefToName);
      }
      return result;
    }

    return obj;
  }

  /**
   * Transform column name references back to field IDs
   */
  function transformColumnNameReferences(obj, nameToFieldId, sourceNameToDataRef = {}) {
    if (typeof obj === 'string') {
      let result = obj;

      result = result.replace(/\{\{@source:([^}]+)\}\}/g, (match, sourceName) => {
        const dataRef = sourceNameToDataRef[sourceName];
        if (dataRef) {
          return `{{${dataRef}}}`;
        }
        return match;
      });

      result = result.replace(/\{\{@([^}]+)\}\}/g, (match, colName) => {
        const fieldId = nameToFieldId[colName];
        if (fieldId) {
          return `{{${fieldId}}}`;
        }
        return match;
      });

      return result;
    }

    if (Array.isArray(obj)) {
      return obj.map(item => transformColumnNameReferences(item, nameToFieldId, sourceNameToDataRef));
    }

    if (obj && typeof obj === 'object') {
      const result = {};
      for (const [key, value] of Object.entries(obj)) {
        result[key] = transformColumnNameReferences(value, nameToFieldId, sourceNameToDataRef);
      }
      return result;
    }

    return obj;
  }

  // ===========================================
  // CREATE TABLE COLUMNS
  // ===========================================

  async function createField(tableId, viewId, fieldConfig) {
    const payload = {
      ...fieldConfig,
      activeViewId: viewId,
      attributionData: { created_from: 'claymate_free_extension' }
    };

    if (fieldConfig.type === 'text') {
      payload.typeSettings = {
        dataTypeSettings: { type: 'text' },
        ...(payload.typeSettings || {})
      };
    }

    if (fieldConfig.type === 'formula') {
      if (payload.typeSettings) {
        payload.typeSettings = {
          ...payload.typeSettings,
          dataTypeSettings: payload.typeSettings.dataTypeSettings || { type: 'text' },
          formulaType: payload.typeSettings.formulaType || 'text'
        };
      } else {
        payload.typeSettings = {
          dataTypeSettings: { type: 'text' },
          formulaType: 'text',
          formulaText: '""'
        };
      }
    }

    if (fieldConfig.type === 'action' && payload.typeSettings) {
      payload.typeSettings = {
        ...payload.typeSettings,
        useStaticIP: payload.typeSettings.useStaticIP ?? false,
        dataTypeSettings: payload.typeSettings.dataTypeSettings || { type: 'json' }
      };
    }

    return clayApi(`/tables/${tableId}/fields`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  function mapColumnType(portableType) {
    const typeMap = {
      'basic': 'text',
      'text': 'text',
      'action': 'action',
      'formula': 'formula',
      'source': 'source'
    };
    return typeMap[portableType] || 'text';
  }

  function extractDependencies(typeSettings) {
    if (!typeSettings) return [];

    const deps = new Set();
    const jsonStr = JSON.stringify(typeSettings);

    const sourceMatches = jsonStr.matchAll(/\{\{@source:([^}]+)\}\}/g);
    for (const match of sourceMatches) {
      deps.add(match[1]);
    }

    const fieldMatches = jsonStr.matchAll(/\{\{@([^}]+)\}\}/g);
    for (const match of fieldMatches) {
      if (!match[1].startsWith('source:')) {
        deps.add(match[1]);
      }
    }

    return Array.from(deps);
  }

  function sortByDependencies(columns) {
    const depMap = {};
    const columnByName = {};

    for (const col of columns) {
      columnByName[col.name] = col;
      depMap[col.name] = extractDependencies(col.typeSettings);
    }

    const result = [];
    const visited = new Set();
    const visiting = new Set();

    function visit(name) {
      if (visited.has(name)) return;
      if (visiting.has(name)) return;

      visiting.add(name);

      for (const dep of depMap[name] || []) {
        if (columnByName[dep]) {
          visit(dep);
        }
      }

      visiting.delete(name);
      visited.add(name);

      if (columnByName[name]) {
        result.push(columnByName[name]);
      }
    }

    for (const col of columns) {
      if (col.type === 'source') {
        visit(col.name);
      }
    }

    for (const col of columns) {
      if (col.type !== 'source') {
        visit(col.name);
      }
    }

    return result;
  }

  function needsReferenceResolution(col) {
    if (!col.typeSettings) return false;
    const jsonStr = JSON.stringify(col.typeSettings);
    return jsonStr.includes('{{@');
  }

  async function createFieldsFromSchema(tableId, viewId, portableSchema) {
    const { fields: existingFields } = await fetchFullFieldConfigs(tableId, viewId);

    const results = [];

    const nameToId = {};
    existingFields.forEach(f => {
      nameToId[f.name] = f.id;
    });

    const sourceNameToDataRef = {};

    const sortedColumns = sortByDependencies(portableSchema.columns);

    console.log(`[ClayMate Lite] Creating ${sortedColumns.length} columns...`);

    const context = getTableContext();
    const workspaceId = context.workspaceId;

    for (const col of sortedColumns) {
      const colType = mapColumnType(col.type);
      const hasDependencies = needsReferenceResolution(col);

      try {
        if (colType === 'source' && col.sourceDetails && col.sourceDetails.length > 0) {
          const createdSourceIds = [];

          for (const sourceDetail of col.sourceDetails) {
            try {
              const transformedTypeSettings = transformColumnNameReferences(
                JSON.parse(JSON.stringify(sourceDetail.typeSettings)),
                nameToId,
                sourceNameToDataRef
              );

              const sourceResult = await createSource(workspaceId, tableId, {
                name: sourceDetail.name,
                type: sourceDetail.type,
                typeSettings: transformedTypeSettings
              });

              const sourceId = sourceResult.id || sourceResult.source?.id;
              let dataFieldId = sourceResult.dataFieldId || sourceResult.source?.dataFieldId;

              if (sourceId) {
                createdSourceIds.push(sourceId);

                if (!dataFieldId) {
                  try {
                    const sourceDetails = await fetchSourceDetails(sourceId);
                    dataFieldId = sourceDetails.dataFieldId;
                  } catch (e) {
                    // ignore
                  }
                }

                if (dataFieldId) {
                  sourceNameToDataRef[col.name] = dataFieldId;
                }
              }
            } catch (sourceError) {
              console.error(`[ClayMate Lite] Failed to create source "${sourceDetail.name}":`, sourceError.message);
            }

            await new Promise(r => setTimeout(r, 150));
          }

          if (createdSourceIds.length > 0) {
            const fieldConfig = {
              name: col.name,
              type: 'source',
              typeSettings: {
                sourceIds: createdSourceIds,
                canCreateRecords: col.typeSettings?.canCreateRecords ?? true
              }
            };

            const result = await createField(tableId, viewId, fieldConfig);
            results.push({ success: true, name: col.name, result, type: 'source' });

            const fieldId = result.field?.id || result.id;
            if (fieldId) {
              nameToId[col.name] = fieldId;
            }
          } else {
            throw new Error('No sources were created successfully');
          }
        } else {
          const fieldConfig = {
            name: col.name,
            type: colType
          };

          if (col.typeSettings) {
            if (hasDependencies) {
              fieldConfig.typeSettings = transformColumnNameReferences(
                JSON.parse(JSON.stringify(col.typeSettings)),
                nameToId,
                sourceNameToDataRef
              );
            } else {
              fieldConfig.typeSettings = col.typeSettings;
            }
          }

          const result = await createField(tableId, viewId, fieldConfig);
          results.push({ success: true, name: col.name, result });

          const fieldId = result.field?.id || result.id;
          if (fieldId) {
            nameToId[col.name] = fieldId;
          }
        }
      } catch (error) {
        console.error(`[ClayMate Lite] Failed to create "${col.name}":`, error.message);
        results.push({ success: false, name: col.name, error: error.message });
      }

      await new Promise(r => setTimeout(r, 150));
    }

    return results;
  }

  // ===========================================
  // UI COMPONENTS
  // ===========================================

  function injectUI() {
    if (document.getElementById('claymate-free-container')) return;

    const container = document.createElement('div');
    container.id = 'claymate-free-container';

    const iconUrl = chrome.runtime.getURL('icon.png');

    container.innerHTML = `
      <button id="claymate-free-toggle" title="ClayMate Lite">
        <img src="${iconUrl}" alt="ClayMate Lite" />
      </button>

      <div id="claymate-free-panel">
        <div class="ctc-header">
          <h3>ClayMate Lite</h3>
          <button class="ctc-close" id="ctc-close">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
            </svg>
          </button>
        </div>

        <div class="ctc-body">
          <!-- Selected Columns Section -->
          <div class="ctc-section ctc-selection-section" id="ctc-selection-section" style="display: none;">
            <div class="ctc-section-title">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style="vertical-align: middle; margin-right: 4px;">
                <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
              </svg>
              <span id="ctc-selection-count">0 Columns Selected</span>
            </div>
            <div class="ctc-selected-list" id="ctc-selected-list"></div>
            <div class="ctc-btn-row">
              <button class="ctc-btn ctc-btn-selection" id="ctc-copy-selected-btn">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/>
                </svg>
                Copy Selected
              </button>
            </div>
            <div id="ctc-selection-status" class="ctc-status"></div>
          </div>

          <div class="ctc-section">
            <div class="ctc-section-title">Export Schema</div>
            <div class="ctc-btn-row">
              <button class="ctc-btn ctc-btn-primary" id="ctc-copy-btn">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/>
                </svg>
                Copy All
              </button>
              <button class="ctc-btn ctc-btn-primary" id="ctc-export-btn">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                </svg>
                Export JSON
              </button>
            </div>
            <div id="ctc-copy-status" class="ctc-status"></div>
          </div>

          <div class="ctc-section">
            <div class="ctc-section-title">Import Schema</div>
            <div class="ctc-btn-row">
              <button class="ctc-btn ctc-btn-secondary" id="ctc-import-btn">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M9 16h6v-6h4l-7-7-7 7h4v6zm-4 2h14v2H5v-2z"/>
                </svg>
                Import JSON
              </button>
            </div>
            <input type="file" id="ctc-file-input" accept=".json" style="display: none;" />
            <textarea
              class="ctc-textarea"
              id="ctc-paste-input"
              placeholder="Or paste schema JSON here..."
            ></textarea>
            <button class="ctc-btn ctc-btn-secondary" id="ctc-paste-btn">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                <path d="M19 2h-4.18C14.4.84 13.3 0 12 0c-1.3 0-2.4.84-2.82 2H5c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-7 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm7 18H5V4h2v3h10V4h2v16z"/>
              </svg>
              Create Columns
            </button>
            <div id="ctc-paste-status" class="ctc-status"></div>
            <div class="ctc-info">
              Note: This will create new columns. Existing columns won't be modified.
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(container);

    // Event listeners
    const toggleBtn = document.getElementById('claymate-free-toggle');
    const panel = document.getElementById('claymate-free-panel');
    const closeBtn = document.getElementById('ctc-close');
    const copyBtn = document.getElementById('ctc-copy-btn');
    const exportBtn = document.getElementById('ctc-export-btn');
    const importBtn = document.getElementById('ctc-import-btn');
    const fileInput = document.getElementById('ctc-file-input');
    const pasteBtn = document.getElementById('ctc-paste-btn');
    const copySelectedBtn = document.getElementById('ctc-copy-selected-btn');

    toggleBtn.addEventListener('click', () => {
      panel.classList.toggle('open');
    });

    closeBtn.addEventListener('click', () => {
      panel.classList.remove('open');
    });

    copyBtn.addEventListener('click', handleCopy);
    exportBtn.addEventListener('click', handleExport);
    importBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', handleImport);
    pasteBtn.addEventListener('click', handlePaste);
    copySelectedBtn.addEventListener('click', handleCopySelected);

    startSelectionWatcher();
  }

  function startSelectionWatcher() {
    let lastSelection = [];

    function updateSelectionUI() {
      const selected = getSelectedColumns();
      const selectionSection = document.getElementById('ctc-selection-section');
      const selectionCount = document.getElementById('ctc-selection-count');
      const selectedList = document.getElementById('ctc-selected-list');

      if (!selectionSection) return;

      const selectionChanged = JSON.stringify(selected) !== JSON.stringify(lastSelection);
      if (!selectionChanged) return;

      lastSelection = selected;

      if (selected.length > 0) {
        selectionSection.style.display = 'block';
        selectionCount.textContent = `${selected.length} Column${selected.length > 1 ? 's' : ''} Selected`;

        selectedList.innerHTML = selected
          .map(name => `<span class="ctc-selected-tag">${escapeHtml(name)}</span>`)
          .join('');
      } else {
        selectionSection.style.display = 'none';
        selectedList.innerHTML = '';
      }
    }

    setInterval(updateSelectionUI, 250);

    document.addEventListener('click', () => {
      setTimeout(updateSelectionUI, 50);
    });

    updateSelectionUI();
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function showStatus(elementId, message, type) {
    const el = document.getElementById(elementId);
    el.textContent = message;
    el.className = `ctc-status ${type}`;
  }

  async function handleCopy() {
    const copyBtn = document.getElementById('ctc-copy-btn');
    const originalContent = copyBtn.innerHTML;

    try {
      const context = getTableContext();

      if (!context.isTablePage) {
        showStatus('ctc-copy-status', 'Not on a Clay table page', 'error');
        return;
      }

      copyBtn.innerHTML = '<span class="ctc-spinner"></span> Copying...';
      copyBtn.disabled = true;

      const { fields, fieldOrder } = await fetchFullFieldConfigs(context.tableId, context.viewId);

      if (fields.length === 0) {
        showStatus('ctc-copy-status', 'No columns found to copy', 'error');
        return;
      }

      const portable = schemaToPortable(fields, fieldOrder);
      const json = JSON.stringify(portable, null, 2);
      await navigator.clipboard.writeText(json);

      showStatus('ctc-copy-status', `Copied ${fields.length} columns to clipboard`, 'success');

    } catch (error) {
      console.error('Copy failed:', error);
      showStatus('ctc-copy-status', `Error: ${error.message}`, 'error');
    } finally {
      copyBtn.innerHTML = originalContent;
      copyBtn.disabled = false;
    }
  }

  async function handleCopySelected() {
    const copyBtn = document.getElementById('ctc-copy-selected-btn');
    const originalContent = copyBtn.innerHTML;

    try {
      const context = getTableContext();

      if (!context.isTablePage) {
        showStatus('ctc-selection-status', 'Not on a Clay table page', 'error');
        return;
      }

      const selectedIds = getSelectedColumnIds();

      if (selectedIds.length === 0) {
        showStatus('ctc-selection-status', 'No columns selected', 'error');
        return;
      }

      copyBtn.innerHTML = '<span class="ctc-spinner"></span> Copying...';
      copyBtn.disabled = true;

      const { fields, fieldOrder } = await fetchFullFieldConfigs(context.tableId, context.viewId);

      const selectedFields = fields.filter(f => selectedIds.includes(f.id));
      const selectedFieldOrder = fieldOrder.filter(id => selectedIds.includes(id));

      if (selectedFields.length === 0) {
        showStatus('ctc-selection-status', 'Could not find selected columns', 'error');
        return;
      }

      const portable = schemaToPortable(selectedFields, selectedFieldOrder);
      const json = JSON.stringify(portable, null, 2);
      await navigator.clipboard.writeText(json);

      showStatus('ctc-selection-status', `Copied ${selectedFields.length} column${selectedFields.length > 1 ? 's' : ''}`, 'success');

    } catch (error) {
      console.error('Copy selected failed:', error);
      showStatus('ctc-selection-status', `Error: ${error.message}`, 'error');
    } finally {
      copyBtn.innerHTML = originalContent;
      copyBtn.disabled = false;
    }
  }

  async function handleExport() {
    const exportBtn = document.getElementById('ctc-export-btn');
    const originalContent = exportBtn.innerHTML;

    try {
      const context = getTableContext();

      if (!context.isTablePage) {
        showStatus('ctc-copy-status', 'Not on a Clay table page', 'error');
        return;
      }

      exportBtn.innerHTML = '<span class="ctc-spinner"></span> Exporting...';
      exportBtn.disabled = true;

      const { fields, fieldOrder } = await fetchFullFieldConfigs(context.tableId, context.viewId);

      if (fields.length === 0) {
        showStatus('ctc-copy-status', 'No columns found to export', 'error');
        return;
      }

      const portable = schemaToPortable(fields, fieldOrder);
      const json = JSON.stringify(portable, null, 2);

      const date = new Date().toISOString().split('T')[0];
      const filename = `clay-schema-${context.tableId}-${date}.json`;

      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      showStatus('ctc-copy-status', `Exported ${fields.length} columns to ${filename}`, 'success');

    } catch (error) {
      console.error('Export failed:', error);
      showStatus('ctc-copy-status', `Error: ${error.message}`, 'error');
    } finally {
      exportBtn.innerHTML = originalContent;
      exportBtn.disabled = false;
    }
  }

  async function handleImport(event) {
    const file = event.target.files[0];
    if (!file) return;

    try {
      const text = await file.text();
      const pasteInput = document.getElementById('ctc-paste-input');

      try {
        JSON.parse(text);
      } catch (e) {
        showStatus('ctc-paste-status', 'Invalid JSON file', 'error');
        return;
      }

      pasteInput.value = text;
      showStatus('ctc-paste-status', `Loaded ${file.name} - click "Create Columns" to import`, 'info');

    } catch (error) {
      console.error('Import failed:', error);
      showStatus('ctc-paste-status', `Error reading file: ${error.message}`, 'error');
    } finally {
      event.target.value = '';
    }
  }

  async function handlePaste() {
    const pasteBtn = document.getElementById('ctc-paste-btn');
    const pasteInput = document.getElementById('ctc-paste-input');
    const originalContent = pasteBtn.innerHTML;

    try {
      const context = getTableContext();

      if (!context.isTablePage) {
        showStatus('ctc-paste-status', 'Not on a Clay table page', 'error');
        return;
      }

      const inputText = pasteInput.value.trim();
      if (!inputText) {
        showStatus('ctc-paste-status', 'Please paste a schema JSON first', 'error');
        return;
      }

      let schema;
      try {
        schema = JSON.parse(inputText);
      } catch (e) {
        showStatus('ctc-paste-status', 'Invalid JSON format', 'error');
        return;
      }

      if (!schema.columns || !Array.isArray(schema.columns)) {
        showStatus('ctc-paste-status', 'Invalid schema: missing columns array', 'error');
        return;
      }

      pasteBtn.innerHTML = '<span class="ctc-spinner"></span> Creating...';
      pasteBtn.disabled = true;

      const results = await createFieldsFromSchema(context.tableId, context.viewId, schema);

      const successful = results.filter(r => r.success).length;
      const failed = results.filter(r => !r.success).length;

      if (failed === 0) {
        showStatus('ctc-paste-status', `Created ${successful} columns. Refresh to see them.`, 'success');
      } else {
        showStatus('ctc-paste-status', `Created ${successful}, failed ${failed}. Check console.`, 'info');
      }

    } catch (error) {
      console.error('Paste failed:', error);
      showStatus('ctc-paste-status', `Error: ${error.message}`, 'error');
    } finally {
      pasteBtn.innerHTML = originalContent;
      pasteBtn.disabled = false;
    }
  }

  // ===========================================
  // INITIALIZATION
  // ===========================================

  function init() {
    if (!window.location.href.includes('app.clay.com')) return;

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', injectUI);
    } else {
      setTimeout(injectUI, 1000);
    }

    console.log('[ClayMate Lite] Extension loaded');
  }

  init();

})();
