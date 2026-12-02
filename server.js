const dotenv = require("dotenv");
dotenv.config();

const express = require("express");
const cors = require("cors");
const app = express();
const port = process.env.PORT || 3000;

app.use(express.json({limit: "1mb"}));


app.post("/api/chat", async (req, res)=>{
    try{
        const {message} = req.body;
        if(!message){
            return res.status(400).json({error: "Message is required"});
        }
        const responseResult = await fetch(`${process.env.OLLAMA_API_URL}`,{
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                model: "qwen3:8b",
                messages: [
                    {
                        role: "user",
                        content: message
                    }
                ]
            })
        })

        return res.status(200).json({
            result: responseResult,
            message: responseResult.data[0].message.content
        })
    }catch(err){
        return res.status(500).json({error: err.message});
    }
})


app.get("/health", (req, res) => {
  return res.json({status: "Healthy", message:"Server is running smoothly"});
});

app.listen(port, () =>{
    console.log(`Server is running on port ${port}`);
})