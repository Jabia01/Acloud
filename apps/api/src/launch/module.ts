import {BadRequestException,Body,Controller,ForbiddenException,Get,HttpCode,Inject,Module,Post,Req,UseGuards,UseInterceptors} from '@nestjs/common';
import {DatabaseService} from '../database.service';
import {AuthModule} from '../auth/auth.module';
import {SessionGuard,type AuthRequest} from '../auth/session.guard';
import {AuthNoStore} from '../auth/safe-errors';
import {launchConfiguration} from './config';

// Current published notices and the customer's acceptance. Re-acceptance is
// needed before new uploads after a notice version change; reading and
// restoring existing backups never depends on it.
@Controller('launch')@UseInterceptors(AuthNoStore)
export class LaunchController{
 constructor(@Inject(DatabaseService)private db:DatabaseService){}
 private current(){const launch=launchConfiguration();if(!launch?.enabled)throw new ForbiddenException('Not available');return launch;}
 @Get('notices')
 notices(){const launch=this.current();return{version:launch.noticeVersion,privacyUrl:launch.privacyUrl,termsUrl:launch.termsUrl};}
 @Get('notices/status')@UseGuards(SessionGuard)
 async status(@Req()r:AuthRequest){const launch=this.current();const accepted=(await this.db.query('SELECT accepted_at FROM notice_acceptances WHERE user_id=$1 AND notice_version=$2::date',[r.principal.userId,launch.noticeVersion])).rowCount===1;return{...this.notices(),accepted};}
 @Post('notices/accept')@HttpCode(200)@UseGuards(SessionGuard)
 async accept(@Req()r:AuthRequest,@Body()b:unknown){const launch=this.current();const body=b as Record<string,unknown>|null;if(!body||typeof body!=='object'||Object.keys(body).some(k=>k!=='version')||body.version!==launch.noticeVersion)throw new BadRequestException('Accept the current privacy policy and terms');await this.db.query('INSERT INTO notice_acceptances(user_id,notice_version) VALUES($1,$2::date) ON CONFLICT DO NOTHING',[r.principal.userId,launch.noticeVersion]);return{version:launch.noticeVersion,accepted:true};}
}
@Module({imports:[AuthModule],controllers:[LaunchController],providers:[DatabaseService]})
export class LaunchModule{}
