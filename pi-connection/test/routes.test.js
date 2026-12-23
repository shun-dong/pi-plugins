import test from "node:test"
import assert from "node:assert/strict"
import { endpoint } from "../routes.js"
import { sharedClient } from "../shared.js"

const model={provider:"example",api:"anthropic-messages",baseUrl:"https://api.example.test/v1"}
const url=model.baseUrl+"/messages"
const init={method:"POST",headers:{"x-api-key":"mock"},body:"{}"}

test("relay checks origin, protocol, credentials and transport compatibility",()=>{
  assert.equal(endpoint(model,url,init),url)
  for (const input of ["https://other.test/v1/messages",url+"?key=private",url+"#fragment",
    "https://u:p@api.example.test/v1","http://api.example.test/v1"]) assert.equal(endpoint(model,input,init),undefined)
  for (const extra of [{dispatcher:{}},{agent:{}},{method:"GET"},{headers:{}},{body:new ReadableStream()},
    {headers:{...init.headers,cookie:"session=private"}}]) assert.equal(endpoint(model,url,{...init,...extra}),undefined)
  const service=sharedClient({})
  assert.equal(service.forModel({...model,api:"bedrock-converse-stream"},"chat").fetch,undefined)
  assert.equal(service.forModel(model,"chat",async()=>{}).fetch,undefined)
  service.dispose()
})
