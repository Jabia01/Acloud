import {Controller,Get,Inject,Injectable,Module,Req,UseGuards,UseInterceptors} from '@nestjs/common';
import {DatabaseService} from '../database.service';
import {AuthModule} from '../auth/auth.module';
import {SessionGuard,type AuthRequest} from '../auth/session.guard';
import {AuthNoStore} from '../auth/safe-errors';
import type {Principal} from '../auth/auth.service';
import {BetaPolicy} from '../beta/policy';
import {EntitlementService} from '../billing/entitlement';
import {automaticConfigured,automaticPolicy} from './policy';

@Injectable()export class AutomaticBackupService{
 constructor(@Inject(DatabaseService)private db:DatabaseService,@Inject(BetaPolicy)private beta:BetaPolicy){}
 async policy(p:Principal){
  const configured=automaticConfigured();
  const row=(await this.db.query("SELECT blocked FROM beta_switches WHERE name='automatic_backup'")).rows[0];
  let uploadsOpen=true;
  try{await this.beta.open('uploads');await this.beta.open('multipart');}catch{uploadsOpen=false;}
  // Same lock order and plan logic as uploads; an unreadable entitlement fails closed.
  let quota:{remainingBytes:number}|undefined;
  try{quota=await this.db.transaction(async c=>{await c.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[p.userId]);const e=await EntitlementService.lock(c,p.userId);return{remainingBytes:e.remainingBytes};});}catch{quota=undefined;}
  return automaticPolicy({configured,switchBlocked:row?.blocked,uploadsOpen,quota});
 }
}

@Controller('backup')@UseGuards(SessionGuard)@UseInterceptors(AuthNoStore)export class AutomaticBackupController{
 constructor(@Inject(AutomaticBackupService)private service:AutomaticBackupService){}
 @Get('automatic')policy(@Req()r:AuthRequest){return this.service.policy(r.principal);}
}

@Module({imports:[AuthModule],controllers:[AutomaticBackupController],providers:[DatabaseService,AutomaticBackupService]})export class AutomaticBackupModule{}
