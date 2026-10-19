import { app } from './app.js';

const port=Number(process.env.PORT)||4000;
app.listen(port,()=>console.log(JSON.stringify({level:'info',message:'Placement API listening',port,environment:process.env.NODE_ENV||'development'})));
