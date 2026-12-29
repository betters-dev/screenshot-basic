do
    local results = {}
    local correlationId = 0
    local DEFAULT_NUI_CALLBACK_URL <const> = ('https://%s/screenshot_created'):format(GetCurrentResourceName())

    -- The UI answers every request, unless it is not loaded yet or has stopped.
    -- These are longer than its own limits in ui/src/webworker.ts:
    -- 16 queued and 4 active screenshots, with up to 2 minutes for each upload.
    local SCREENSHOT_TIMEOUT <const> = 11 * 60 * 1000
    -- On top of the clip itself: encoder start and flush, and the upload.
    local VIDEO_TIMEOUT <const> = 3 * 60 * 1000
    local VIDEO_MAX_DURATION <const> = 5 * 60 * 1000

    local DEFAULT_OPTIONS <const> = {
        encoding = 'jpg',
        quality = 0.92,
        headers = {}
    }

    local function prepareRequest(options, cb)
        local realOptions = (type(options) == 'table') and options or {}
        local realCb = (type(options) == 'function') and options or cb
        local finalOptions = {
            encoding = realOptions.encoding or DEFAULT_OPTIONS.encoding,
            quality  = realOptions.quality or DEFAULT_OPTIONS.quality,
            headers  = realOptions.headers or DEFAULT_OPTIONS.headers,
            fields   = realOptions.fields or {},
        }

        for k, v in pairs(realOptions) do
            if finalOptions[k] == nil then finalOptions[k] = v end
        end
        local id = correlationId
        results[id] = realCb
        correlationId = id + 1

        finalOptions.correlation = id
        return finalOptions, realCb
    end

    local function answer(id, data)
        local callback = results[id]

        if callback then
            results[id] = nil
            callback(data)
        end
    end

    local function sendRequest(req, timeout)
        local id = req.correlation

        SendNUIMessage({ request = req })
        SetTimeout(timeout, function()
            answer(id, nil)
        end)
    end

    exports('requestScreenshot', function(options, cb)
        local req = type(options) == 'table' and options['__cfx_functionReference'] and prepareRequest({}, options) or prepareRequest(options, cb)

        req.resultURL = nil
        req.targetField = nil
        req.targetURL = DEFAULT_NUI_CALLBACK_URL

        sendRequest(req, SCREENSHOT_TIMEOUT)
    end)

    exports('requestScreenshotUpload', function(url, field, options, cb)
        local req = type(options) == 'table' and options['__cfx_functionReference'] and prepareRequest({}, options) or prepareRequest(options, cb)

        req.targetURL = url
        req.targetField = field
        req.resultURL = DEFAULT_NUI_CALLBACK_URL

        sendRequest(req, SCREENSHOT_TIMEOUT)
    end)

    exports('requestRecordVideoUpload', function(url, field, options, cb)
        local req = type(options) == 'table' and options['__cfx_functionReference'] and prepareRequest({}, options) or prepareRequest(options, cb)

        req.targetURL = url
        req.targetField = field
        req.resultURL = DEFAULT_NUI_CALLBACK_URL
        req.recordVideo = true
        req.duration = math.min(tonumber(req.duration) or 5000, VIDEO_MAX_DURATION)

        sendRequest(req, req.duration + VIDEO_TIMEOUT)
    end)

    RegisterNuiCallback('screenshot_created', function(body, cb)
        cb(true)
        answer(body.id, body.data)
    end)
end
