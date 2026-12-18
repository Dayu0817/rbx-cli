// Only the JSON payload varies. No record or user-supplied string is executed.
export function changelogScript(payload: object) {
  return 'local payload = ' + JSON.stringify(JSON.stringify(payload)) + '\n' + studio;
}
const studio = String.raw`
local http = game:GetService("HttpService")
local editor = game:GetService("ScriptEditorService")
local q = http:JSONDecode(payload)
local function encode(value) return http:JSONEncode(value) end
local function child(parent,name,class,create)
    if not parent then return end
    local result
    for _,v in parent:GetChildren() do
        if v.Name == name then
            if result or v.ClassName ~= class then
                local reason = result and "存在多个同名对象" or ("实际类型为 "..v.ClassName)
                error("改动记录操作失败。"..v:GetFullName().." "..reason.."，此处需要唯一的 "..class.."。"
                    .."请 Agent 停止本次操作，向用户报告冲突路径和原因，请用户在 Studio 中处理后再重试。"
                    .."不要自行改名、删除或迁移对象，也不要绕过 CLI 手写改动记录。", 0)
            end
            result = v
        end
    end
    if not result and create then
        result = Instance.new(class)
        result.Name = name
        if class == "ModuleScript" then result.Source = "return {\n}\n" end
        result.Parent = parent
    end
    return result
end

-- A closed grammar: canonical indented tables, quoted strings and integer IDs.
local order = {"id","time","user","userId","agent","model","title","request","changes","path","target","detail","decision","verify","notes","audit","status","summary"}
local function render(value,indent)
    if type(value) == "string" then
        return '"'..value:gsub("\\","\\\\"):gsub('"','\\"'):gsub("\r","\\r"):gsub("\n","\\n"):gsub("\t","\\t")..'"'
    end
    if type(value) == "number" then return string.format("%.0f",value) end
    local deeper = indent.."    "
    local lines = {"{"}
    for _,key in order do
        if value[key] ~= nil then table.insert(lines,deeper..key.." = "..render(value[key],deeper)..",") end
    end
    for _,item in ipairs(value) do table.insert(lines,deeper..render(item,deeper)..",") end
    table.insert(lines,indent.."}")
    return table.concat(lines,"\n")
end
local function source(rows) return "return "..render(rows,"").."\n" end
local function parse(raw,day)
    local errorText = "Invalid changelog "..day.."; refusing to overwrite"
    local stack,rows = {},{}
    raw = raw:gsub("\r\n","\n")
    for line in raw:gmatch("[^\n]+") do
        if line == "return {" then
            table.insert(stack,rows)
        elseif line:match("^%s*},?$") then
            assert(#stack>0,errorText)
            table.remove(stack)
        else
            local parent = stack[#stack]
            assert(parent and #stack<=4,errorText)
            local key,token = line:match("^%s+(%w+) = (.*),$")
            if not key then
                key = line:match("^%s+(%w+) = {$")
                token = key and "{" or line:match("^%s+(.*),$") or line:match("^%s+({)$")
            end
            assert(token,errorText)
            local val
            if token == "{" then
                val = {}
                table.insert(stack,val)
            elseif token:sub(1,1) == '"' and token:sub(-1) == '"' then
                val = http:JSONDecode("["..token.."]")[1]
                assert(type(val)=="string",errorText)
            else
                assert(token:match("^%d+$"),errorText)
                val = tonumber(token)
            end
            parent[key or #parent+1] = val
        end
    end
    assert(#stack==0 and source(rows)==raw,errorText)
    assert(#rows==0 and next(rows)==nil or #rows>0,errorText)
    local index = {}
    for _,r in ipairs(rows) do
        assert(type(r)=="table" and type(r.id)=="string" and not index[r.id] and r.id:sub(1,6)==day:gsub("-",""):sub(3),errorText)
        assert(r.time and r.user and r.userId and r.title and r.model and r.agent and r.request[1] and r.changes[1] and r.verify.detail and r.audit.status,errorText)
        assert(r.id:match("^%d%d%d%d%d%d%-%x%x%x%x%x%x$") and type(r.userId)=="number",errorText)
        assert(({passed=true,partial=true,untested=true,failed=true})[r.verify.status],errorText)
        assert(({passed=true,pending=true,failed=true})[r.audit.status],errorText)
        for _,msg in ipairs(r.request) do assert(type(msg)=="string",errorText) end
        for _,c in ipairs(r.changes) do assert(type(c.path)=="string" and type(c.detail)=="string",errorText) end
        index[r.id] = r
    end
    return rows,index
end

local function identity()
    local player = game.Players.LocalPlayer
    if player and player.UserId>0 then return player.Name,player.UserId end
    local uid = game:GetService("StudioService"):GetUserId()
    assert(uid>0,"No signed-in Studio user")
    return game.Players:GetNameFromUserIdAsync(uid),uid
end
local function contains(text,query)
    return string.find(string.lower(text),string.lower(query),1,true) ~= nil
end
local function matches(day,r)
    local at = day.." "..r.time
    if q.start and at<q.start or q.stop and at>q.stop then return false end
    if q.audit and r.audit.status~=q.audit or q.unaudited and r.audit.status=="passed" then return false end
    if q.verify and r.verify.status~=q.verify then return false end
    for _,k in {"user","agent","model"} do
        if q[k] and string.lower(q[k])~=string.lower(r[k]) then return false end
    end
    if q.search and not contains(render(r,""),q.search) then return false end
    if q.path then
        for _,c in r.changes do if contains(c.path,q.path) then return true end end
        return false
    end
    return true
end

-- Studio may yield between UpdateSourceAsync and publication of a new Source.
-- Serialize CLI writers in this Edit session without persisting a lock in the place.
local lockName = "RbxChangelogWriteLease"
local lockHost = game:GetService("ScriptEditorService")
local lease
local function acquire()
    local wall = os.clock()
    while true do
        local current = lockHost:GetAttribute(lockName)
        if not current or tonumber(current:match("^%d+")) < os.time() then
            lease = tostring(os.time()+60)..":"..http:GenerateGUID(false)
            lockHost:SetAttribute(lockName,lease)
            break
        end
        assert(os.clock()-wall<35,"Changelog busy")
        task.wait(0.05)
    end
end
local function run()
    assert(tostring(game.PlaceId)==q.place and not game:GetService("RunService"):IsRunning(),"Wrong Studio target")
    local add = q.action=="add"
    local audit = q.action=="audit"
    local user,uid
    if add or audit then user,uid = identity() acquire() end
    local now = os.date("!%Y-%m-%d %H:%M:%S",os.time()+28800)
    local today = now:sub(1,10)
    local folder = child(child(game.ServerStorage,"项目文档","Folder",add),"改动记录","Folder",add)
    local days,modules = {},{}
    if add then
        table.insert(days,today)
    elseif q.groups then
        for day in q.groups do table.insert(days,day) end
    elseif folder then
        local all = q.start or q.stop or q.search or q.path
        for _,v in folder:GetChildren() do
            local day = v.Name
            if day:match("^%d%d%d%d%-%d%d%-%d%d$") and (all or day==today)
                and (not q.start or day>=q.start:sub(1,10)) and (not q.stop or day<=q.stop:sub(1,10)) then
                table.insert(days,day)
            end
        end
    end
    table.sort(days,function(a,b) return a>b end)
    local out = {}
    -- Validate every requested ID before any audit write.
    for _,day in days do
        local v = assert(child(folder,day,"ModuleScript",add),"Missing date "..day)
        modules[day] = v
        local rows,index = parse(editor:GetEditorSource(v),day)
        if q.groups then
            for _,key in q.groups[day] do assert(index[key],"Unknown record "..key) end
        end
        if not add and not audit then
            for _,r in ipairs(rows) do
                if (not q.groups or table.find(q.groups[day],r.id)) and matches(day,r) then
                    local item = q.full and r or {id=r.id,time=r.time,user=r.user,title=r.title,audit={status=r.audit.status}}
                    item.date = day
                    table.insert(out,item)
                end
            end
        end
    end
    if not add and not audit then return {rows=out} end

    local added
    local count = 0
    for _,day in days do
        local v = modules[day]
        local prefix = day:gsub("-",""):sub(3).."-"
        local function newId() return prefix..http:GenerateGUID(false):sub(1,6):lower() end
        local key = q.retryKey and prefix..q.retryKey or newId()
        local problem
        editor:UpdateSourceAsync(v,function(raw)
            local ok,result = pcall(function()
                local rows,index = parse(raw,day)
                if add then
                    local r = q.record
                    r.user,r.userId,r.time,r.audit = user,uid,now:sub(12),{status="pending"}
                    if q.retryKey and index[key] then
                        local previous = index[key]
                        r.id,r.time,r.audit = key,previous.time,previous.audit
                        assert(render(previous,"")==render(r,""),"Operation ID collision or changed input")
                        added = key
                        return raw
                    end
                    while index[key] do key = newId() end
                    r.id = key
                    added = key
                    table.insert(rows,1,r)
                else
                    for _,id in q.groups[day] do
                        local r = assert(index[id],"Missing "..id)
                        local a = q.results[id]
                        if a.status ~= "pending" then
                            a.user,a.userId,a.time,a.agent,a.model = user,uid,now,q.agent,q.model
                        end
                        r.audit = a
                    end
                end
                local text = source(rows)
                assert(#text<200000,"Date script too large")
                return text
            end)
            if ok then return result end
            problem = tostring(result)
            return nil
        end)
        assert(not problem,problem)
        local _,index = parse(editor:GetEditorSource(v),day)
        if add then
            assert(index[added] and render(index[added],"")==render(q.record,""),"Add readback failed; check list")
        else
            for _,id in q.groups[day] do
                assert(render(index[id].audit,"")==render(q.results[id],""),"Audit readback failed: "..id)
                count+=1
            end
        end
    end
    if add then return {id=added,message="Added "..added} end
    return {updated=count,message="Updated "..count}
end
local ok,result = pcall(run)
if lease and lockHost:GetAttribute(lockName)==lease then lockHost:SetAttribute(lockName,nil) end
if not ok then return encode({error=tostring(result)}) end
return encode(result)
`;
